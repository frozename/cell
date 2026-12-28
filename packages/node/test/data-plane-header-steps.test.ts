import { DataPlaneVerbSchema, MAX_MANIFEST_ENTRIES, maxExecTokenLength } from "@cell/contract";
import { type JsonFinding, JsonReader } from "@cell/contract/untrusted";
import { expect, spyOn, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { headerLimits } from "../src/data-plane/header-limits.js";
import { readRequestLine, RequestLine, RequestPipe } from "../src/data-plane/wire.js";
import { encode, exchange, execArgs, lease, line, token } from "./data-plane-fixtures.js";

const KiB = 1024;
const stepBytes = 256 * KiB;

type Step = { readonly reader: JsonReader; readonly bytes: number; readonly turn: number };

/** Records every step of a reader with the turn of the event loop it ran in, until disposed. */
function watchSteps(onStep: (count: number) => void = () => undefined): {
  readonly steps: Step[];
  [Symbol.dispose](): void;
} {
  const steps: Step[] = [];
  let turn = 0;
  let watching = true;
  const next = (): void => {
    turn++;
    if (watching) setImmediate(next);
  };
  setImmediate(next);
  const original = Object.getOwnPropertyDescriptor(JsonReader.prototype, "step")?.value as (
    this: JsonReader,
    bytes: number,
  ) => JsonFinding | undefined;
  const spy = spyOn(JsonReader.prototype, "step").mockImplementation(function (
    this: JsonReader,
    bytes: number,
  ) {
    steps.push({ reader: this, bytes, turn });
    const finding = original.call(this, bytes);
    onStep(steps.length);
    return finding;
  });
  return {
    steps,
    [Symbol.dispose](): void {
      watching = false;
      spy.mockRestore();
    },
  };
}

const planned: Partial<DataPlaneVerbHandlers> = {
  structured: () => Promise.resolve({ ok: true, reply: { planId: "plan", need: [], remove: [] } }),
};

/** A plan request whose line has exactly `bytes` bytes, its line feed not counted. */
function plan(bytes: number, manifest: readonly unknown[] = []): Parameters<typeof exchange>[0] {
  const text = line("sync-plan", { manifest }).padStart(bytes + 1, " ");
  return { command: "sync-plan", chunks: [encode(text)], handlers: planned };
}

// Kills: reading a long header in one step, in larger steps, or in several steps of one turn.
test("a header of the largest size is checked and built in small steps, each in its own turn", async () => {
  const manifest = Array.from({ length: MAX_MANIFEST_ENTRIES }, (_, index) => ({
    type: "directory",
    path: `directory-${String(index)}`,
    size: 0,
    mtime: 1_700_000_000,
    mode: 0o755,
  }));
  const request = plan(16 * KiB * KiB, manifest);
  using watched = watchSteps();
  const result = await exchange(request);
  expect(result.stderr).toBe("");
  const { steps } = watched;
  expect(Math.max(...steps.map(({ bytes }) => bytes))).toBe(stepBytes);
  expect(steps).toHaveLength(2 * 64);
  expect(new Set(steps.map(({ turn }) => turn)).size).toBe(steps.length);
  expect(new Set(steps.map(({ reader }) => reader)).size).toBe(2);
});

// Kills: going from one unfinished long header to another, which keeps what both readers hold.
test("one long header is read to its end before the next one is begun", async () => {
  using watched = watchSteps();
  const results = await Promise.all([1, 2, 3].map((size) => exchange(plan(size * 4 * stepBytes))));
  expect(results.map(({ sshExit }) => sshExit)).toEqual([0, 0, 0]);
  const order = watched.steps.map(({ reader }) => reader);
  const changes = order.filter((reader, index) => reader !== order[index - 1]);
  expect(changes).toHaveLength(6);
  expect(new Set(changes).size).toBe(6);
});

// Kills: reading on for a request whose input has failed, or keeping the others waiting for it.
test("the check of a long header stops at the next step once the input fails", async () => {
  const body = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const stdin = new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.enqueue(encode(line("sync-plan", { manifest: [] }).padStart(8 * stepBytes, " ")));
      body.resolve(controller);
    },
  });
  const controller = await body.promise;
  using watched = watchSteps((count) => {
    if (count === 3) controller.error(new Error("closed"));
  });
  const read = readRequestLine(new RequestPipe(stdin), "sync-plan", () => true);
  expect(await read).toBe("malformed");
  expect(watched.steps).toHaveLength(3);
  expect((await exchange(plan(stepBytes))).sshExit).toBe(0);
});

// Kills: building on for a lease that has ended, or answering with anything but how it ended.
test.each([
  ["released", "lease_invalid"],
  ["preempted", "preempted"],
] as const)("building a long header stops once its lease is %s", async (ended, code) => {
  let state: "active" | typeof ended = "active";
  using watched = watchSteps((count) => {
    if (count === 8 + 3) state = ended;
  });
  const result = await exchange({
    ...plan(8 * stepBytes),
    record: {
      ...lease,
      get state() {
        return state;
      },
    },
  });
  expect(result.stderr).toStartWith(`@@SANDBOX-ERR ${code} `);
  expect(watched.steps).toHaveLength(8 + 3);
  expect(result.calls.some((call) => call.startsWith("begin "))).toBe(false);
});

// Kills: holding a token of any length until its end, or refusing the longest one that may be valid.
test("a token that is too long for any spelling is refused in the first step", async () => {
  const send = (execToken: string): ReturnType<typeof exchange> =>
    exchange({
      command: "sync-plan",
      chunks: [encode(line("sync-plan", {}, "@").replace("@", () => execToken))],
    });
  using watched = watchSteps();
  const long = await send("a".repeat(8 * stepBytes));
  expect(long.stderr).toBe("@@SANDBOX-ERR reject Invalid request header@@\n");
  expect(watched.steps).toHaveLength(1);
  const longest = await send("\\u0061".repeat(maxExecTokenLength));
  expect(longest.stderr).toStartWith("@@SANDBOX-ERR lease_invalid ");
});

/** Every text that JSON.parse is given, or that bytes are turned into, until disposed. */
function watchTexts(): { readonly texts: string[]; [Symbol.dispose](): void } {
  const texts: string[] = [];
  const keep = (text: string): string => {
    texts.push(text);
    return text;
  };
  const parse = JSON.parse.bind(JSON);
  const slice = Object.getOwnPropertyDescriptor(Buffer.prototype, "toString")?.value as (
    this: Buffer,
    ...args: unknown[]
  ) => string;
  const decode = Object.getOwnPropertyDescriptor(TextDecoder.prototype, "decode")?.value as (
    this: TextDecoder,
    ...args: unknown[]
  ) => string;
  const spies = [
    spyOn(JSON, "parse").mockImplementation(
      (text, reviver) => parse(keep(text), reviver) as unknown,
    ),
    spyOn(Buffer.prototype, "toString").mockImplementation(function (
      this: Buffer,
      ...args: unknown[]
    ) {
      return keep(slice.apply(this, args));
    }),
    spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
      this: TextDecoder,
      ...args: unknown[]
    ) {
      return keep(decode.apply(this, args));
    }),
  ];
  return {
    texts,
    [Symbol.dispose](): void {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

// Kills: decoding or parsing arguments, or building them, for a token that has not been verified.
test.each(DataPlaneVerbSchema.options)(
  "%s arguments stay bytes until the token is verified",
  async (verb) => {
    const execToken = `${token()}x`;
    const part = '"marked":["marked",{"marked":"marked\\u0041"}]';
    const { bytes } = headerLimits(verb);
    const empty = line(verb, {}, execToken);
    const args = (text: string): Uint8Array =>
      encode(empty.replace('"args":{}', () => `"args":{${part},"long":"${text}"}`));
    const chunk = args("marked".padEnd(bytes + 1 - args("").length, "."));
    expect(chunk).toHaveLength(bytes + 1);
    using take = spyOn(RequestLine.prototype, "take");
    let result: Awaited<ReturnType<typeof exchange>>;
    let seen: string[];
    {
      using watched = watchTexts();
      result = await exchange({ command: verb, chunks: [chunk] });
      seen = watched.texts;
    }
    expect(result.stderr).toStartWith("@@SANDBOX-ERR lease_invalid ");
    expect(seen).toContain(verb);
    expect(seen).toContain(execToken);
    expect(seen.filter((text) => text.includes("marked"))).toEqual([]);
    expect(take).not.toHaveBeenCalled();
  },
);

// Kills: a list of pairs, or a map inside a list, taken for the environment.
test.each([[[["MODE", "a"]]], [[]], [[{ MODE: "a" }]], [null], ["MODE"]])(
  "an environment sent as %j is refused",
  async (env) => {
    const chunks = [encode(line("exec", { ...execArgs, env }))];
    const result = await exchange({ command: "exec", chunks });
    expect(result.stderr).toBe("@@SANDBOX-ERR reject Invalid request arguments or body@@\n");
    expect(result.calls).not.toContain("handle exec");
  },
);

// Kills: leaving a name of any verb's arguments out of the ones the reader keeps, or taking an unknown one.
test("every argument of every implemented verb is built, and an unknown one is refused", async () => {
  const sha256 = "a".repeat(64);
  const metadata = { size: 0, mtime: 1, mode: 0o755 };
  const requests = {
    hello: {},
    version: {},
    gc: {},
    probe: { bun: "1.4.3" },
    "sync-plan": {
      manifest: [
        { type: "file", path: "file", ...metadata, size: 3, sha256 },
        { type: "symlink", path: "link", ...metadata, link: "file" },
        { type: "directory", path: "directory", ...metadata },
      ],
    },
    "sync-apply": { planId: "plan", bytes: 1024 },
    "git-in": { head: "b".repeat(40), bytes: 3 },
    prepare: {
      lockfileDigest: sha256,
      bun: "1.4.3",
      gitContext: { head: "b".repeat(40), dirty: true },
    },
    exec: { ...execArgs, env: { MODE: "a" }, stdin: "AAAA" },
    run: { ...execArgs, env: { MODE: "a" } },
    signal: { execId: "run", sig: "SIGINT" },
  };
  const take = async (verb: keyof typeof requests, args: unknown): Promise<unknown> => {
    const stdin = new Blob([line(verb, args)]).stream();
    const read = await readRequestLine(new RequestPipe(stdin), verb, () => true);
    if (typeof read === "string") throw new Error(read);
    return (await read.take(() => false))?.args;
  };
  for (const [name, args] of Object.entries(requests)) {
    const verb = name as keyof typeof requests;
    const built = (await take(verb, args)) as { env?: Iterable<[string, unknown]> };
    const shown = "env" in built ? { ...built, env: Object.fromEntries(built.env ?? []) } : built;
    expect(shown as unknown).toEqual(args);
    const chunks = [encode(line(verb, { ...args, constructor: 1 }))];
    const refused = await exchange({
      command: verb,
      chunks,
      record: {
        ...lease,
        implementedVerbs: [verb],
        liveVerbs: [...lease.liveVerbs, "git-in"],
      },
    });
    expect(refused.calls.some((call) => call.startsWith("begin "))).toBe(false);
  }
});
