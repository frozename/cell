import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import {
  encode,
  exchange,
  type ExchangeResult,
  execArgs,
  lease,
  line,
} from "./data-plane-fixtures.js";

type Request = Parameters<typeof exchange>[0];
type Admission = ReturnType<NonNullable<Request["begin"]>>;

const KiB = 1024;
const exec: DataPlaneVerbHandlers["exec"] = () =>
  Promise.resolve({
    ok: true,
    reply: { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
    outputLimited: false,
  });

function command(args: Partial<Record<keyof typeof execArgs, unknown>>, length = 0): Request {
  const text = line("exec", { ...execArgs, ...args });
  return { command: "exec", chunks: [encode(text.padStart(length, " "))], handlers: { exec } };
}

/** Counts turns of the event loop until it is stopped. */
function turns(): { now: () => number; stop: () => void } {
  let count = 0;
  let running = true;
  const next = (): void => {
    if (!running) return;
    count++;
    setImmediate(next);
  };
  setImmediate(next);
  return {
    now: () => count,
    stop: (): void => {
      running = false;
    },
  };
}

// Kills: checking or parsing the long headers of several requests in one turn of the event loop.
test("long headers that are ready together are read in separate turns", async () => {
  const clock = turns();
  const checked: number[] = [];
  const parsed: number[] = [];
  const requests = Array.from({ length: 6 }, (): Request => {
    let first = true;
    return {
      ...command({}, 65 * KiB),
      get record(): typeof lease {
        if (first) checked.push(clock.now());
        first = false;
        return lease;
      },
      begin(): Admission {
        parsed.push(clock.now());
        return { ok: true, signal: new AbortController().signal, finish: () => undefined };
      },
    };
  });
  const results = await Promise.all(requests.map(exchange));
  clock.stop();
  expect(results.map(({ sshExit }) => sshExit)).toEqual([0, 0, 0, 0, 0, 0]);
  expect(new Set([...checked, ...parsed]).size).toBe(12);
});

// Kills: making a short request wait for the long headers of others.
test("a short header does not wait for the long ones before it", async () => {
  const ended: string[] = [];
  const send = async (name: string, request: Request): Promise<void> => {
    expect((await exchange(request)).sshExit).toBe(0);
    ended.push(name);
  };
  await Promise.all([
    ...Array.from({ length: 4 }, () => send("long", command({}, 65 * KiB))),
    send("short", { command: "hello", chunks: [encode(line("hello"))] }),
  ]);
  expect(ended).toEqual(["short", "long", "long", "long", "long"]);
});

/** Runs a command, counting the turns between its admission and its end; `end` ends the lease. */
async function scanned(
  request: Request,
  end = Infinity,
): Promise<{ result: ExchangeResult; turned: number }> {
  const clock = turns();
  const ending = new AbortController();
  let begun = 0;
  const watch = (): void => {
    if (begun > 0 && clock.now() - begun >= end) ending.abort();
    else if (!ending.signal.aborted) setImmediate(watch);
  };
  if (end !== Infinity) watch();
  const result = await exchange({
    ...request,
    begin(): Admission {
      begun = clock.now();
      return { ok: true, signal: ending.signal, finish: () => undefined };
    },
  });
  clock.stop();
  ending.abort();
  return { result, turned: clock.now() - begun };
}

const long = "a ".repeat(4 * KiB * KiB);
const many = Array.from({ length: 20_000 }, () => "a");
const env = Object.fromEntries(many.map((value, index) => [`V${String(index)}`, value]));

// Kills: scanning a long value, or many short ones, of argv or env without a yield.
test.each([
  ["a long argument", { argv: [long] }],
  ["a long environment value", { env: { LABEL: long } }],
  ["many arguments", { argv: many }],
  ["many environment values", { env }],
])("the content check of %s yields the event loop", async (_name, args) => {
  const { result, turned } = await scanned(command(args));
  expect(result.sshExit).toBe(0);
  expect(turned).toBeGreaterThan(5);
});

// Kills: going on with the content check, or running the command, once the lease has ended.
test("a lease that ends during the content check never reaches the handler", async () => {
  const { result, turned } = await scanned(command({ argv: many, env }), 3);
  expect(result.stderr).toBe("@@SANDBOX-ERR lease_invalid Invalid lease@@\n");
  expect(result.calls).not.toContain("handle exec");
  expect(turned).toBeLessThan(10);
});

const key = "ghp_" + "a".repeat(36);

// Kills: dropping a value from the check because of its length or place, or cutting one where two steps meet.
test("credential content is refused wherever it stands", async () => {
  const at = (before: number): string => " ".repeat(before) + key;
  for (const args of [
    { argv: [...many, key] },
    { argv: [...many, long + key] },
    { env: { ...env, LAST: key } },
    { env: { ...env, LAST: long + key } },
    { argv: [at(64 * KiB - 40)] },
    { argv: [at(64 * KiB - 39)] },
    { argv: [at(256 * KiB - 20)] },
    { argv: [`${"é".repeat(128 * KiB - 10)} ${key}`] },
    { argv: [`${"\ud800".repeat(128 * KiB)}${key}`] },
  ]) {
    const { stderr, calls } = await exchange(command(args));
    expect(stderr).toBe("@@SANDBOX-ERR reject Policy refused@@\n");
    expect(calls).not.toContain("handle exec");
  }
});
