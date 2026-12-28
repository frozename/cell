import type { ExecOptions, IsolationChild } from "@cell/executor";

import { expect, test } from "bun:test";

import { OutputBatch } from "../src/exec/output-batch.js";
import { ExecOutput } from "../src/exec/output.js";
import { FakeBackend, FakeClock } from "./exec/fakes.js";
import { turnsDuring } from "./workspace/turns.js";

type Channel = "stdout" | "stderr";
type Sink = (channel: Channel, bytes: Uint8Array, discarded?: Uint8Array) => void;

/** More small chunks than go straight through, so that the last of them are held. */
const BURST = Array.from({ length: 100 }, (_, index) => String.fromCharCode(48 + (index % 64)));

const NEVER = Promise.withResolvers<never>().promise;

function outputFor(sink: Sink, outputMaxBytes = 1 << 24): ExecOutput {
  const options: ExecOptions = {
    kind: "check",
    args: {
      execId: "exec",
      argv: ["tool"],
      cwd: "/workspace",
      env: [],
      stdin: null,
      timeoutS: 5,
      outputMaxBytes,
    },
    limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 5, outputMaxBytes },
    allowedEnv: new Set(),
    isCredentialValue: () => false,
    signal: new AbortController().signal,
    unit: new FakeBackend().unit,
    stdout: (bytes): void => {
      sink("stdout", bytes);
    },
    stderr: (bytes, discarded): void => {
      sink("stderr", bytes, discarded);
    },
  };
  return new ExecOutput(options);
}

/** Waits for both streams to end. The clock never ends the wait early. */
async function settled(output: ExecOutput): Promise<void> {
  expect(await output.drain(new FakeClock())).toBe(true);
}

/** A stream whose next chunk is always ready. */
function ready(chunks: Iterable<Uint8Array>): ReadableStream<Uint8Array> {
  const source = chunks[Symbol.iterator]();
  return new ReadableStream<Uint8Array>({
    pull(controller): void {
      const next = source.next();
      if (next.done === true) controller.close();
      else controller.enqueue(next.value);
    },
  });
}

function repeated(count: number, size: number): Uint8Array[] {
  return Array.from({ length: count }, (_, index) => new Uint8Array(size).fill(index % 251));
}

function child(stdout: Iterable<Uint8Array>, stderr: Iterable<Uint8Array>): IsolationChild {
  return { stdout: ready(stdout), stderr: ready(stderr), exited: NEVER };
}

function openChild(): {
  readonly child: IsolationChild;
  readonly stdout: ReadableStreamDefaultController<Uint8Array>;
  readonly stderr: ReadableStreamDefaultController<Uint8Array>;
} {
  const { unit } = new FakeBackend();
  return {
    child: { stdout: unit.stdout.stream, stderr: unit.stderr.stream, exited: NEVER },
    stdout: unit.stdout.controller,
    stderr: unit.stderr.controller,
  };
}

// Kills: one sink call per chunk of a child that writes a few bytes at a time, or joining chunks out of order.
test.each(["stdout", "stderr"] as const)(
  "small %s chunks are joined, in order and unchanged",
  async (channel) => {
    const chunks = repeated(50_000, 3);
    const received: Uint8Array[] = [];
    const started = performance.now();
    const output = outputFor((from, bytes) => {
      expect(from).toBe(channel);
      received.push(bytes);
    });
    output.attach(channel === "stdout" ? child(chunks, []) : child([], chunks));
    await settled(output);
    const elapsedMs = performance.now() - started;
    expect(Buffer.concat(received).equals(Buffer.concat(chunks))).toBe(true);
    // At most 65 calls for each window of 5 ms, begun or complete, and one per full batch.
    expect(received.length).toBeLessThan(200 + 20 * elapsedMs);
  },
);

// Kills: reusing the memory of a batch the sink has kept, or losing bytes between joined and large chunks.
test("chunks of mixed sizes arrive in order, and the sink may keep them", async () => {
  const sizes = [
    ...BURST.map(() => 1),
    40_000,
    7,
    9,
    16_384,
    16_383,
    16_383,
    16_383,
    16_383,
    100,
    131_072,
    2,
  ];
  const chunks = sizes.map((size, index) => new Uint8Array(size).fill(index + 1));
  const received: Uint8Array[] = [];
  const output = outputFor((_, bytes) => {
    received.push(bytes);
  });
  output.attach(child(chunks, []));
  await output.drain(new FakeClock());
  expect(Buffer.concat(received).equals(Buffer.concat(chunks))).toBe(true);
});

// Kills: holding a chunk until more output or the end of the stream arrives.
test("held output is passed on while the child stays quiet", async () => {
  const pipes = openChild();
  let received = "";
  const all = Promise.withResolvers<undefined>();
  const output = outputFor((_, bytes) => {
    received += Buffer.from(bytes).toString();
    if (received.length === BURST.length) all.resolve(undefined);
  });
  output.attach(pipes.child);
  for (const text of BURST) pipes.stdout.enqueue(Buffer.from(text));
  await all.promise;
  expect(received).toBe(BURST.join(""));
});

// Kills: dropping held bytes when an exec ends before its streams do, or passing on output after that.
test("ending an exec passes on what is held and nothing later", async () => {
  const pipes = openChild();
  const clock = new FakeClock();
  let received = "";
  const output = outputFor((_, bytes) => {
    received += Buffer.from(bytes).toString();
  });
  output.attach(pipes.child);
  for (const text of BURST) pipes.stderr.enqueue(Buffer.from(text));
  await Bun.sleep(0);
  const before = received.length;
  const drained = output.drain(clock);
  clock.advance(100);
  expect(await drained).toBe(true);
  expect(before).toBeLessThan(BURST.length);
  expect(received).toBe(BURST.join(""));
  await Bun.sleep(20);
  expect(received).toBe(BURST.join(""));
});

// Kills: counting the cap when bytes are passed on instead of when they arrive.
test("the cap is shared by both channels in order of arrival", async () => {
  const pipes = openChild();
  const received = { stdout: "", stderr: "" };
  const output = outputFor((channel, bytes) => {
    received[channel] += Buffer.from(bytes).toString();
  }, BURST.length + 3);
  output.attach(pipes.child);
  for (const text of BURST) pipes.stderr.enqueue(Buffer.from(text));
  await Bun.sleep(0);
  pipes.stdout.enqueue(Buffer.from("cdefg"));
  await Bun.sleep(0);
  pipes.stderr.enqueue(Buffer.from("h"));
  pipes.stdout.close();
  pipes.stderr.close();
  expect(await output.drain(new FakeClock())).toBe(true);
  expect(received).toEqual({ stdout: "cde", stderr: BURST.join("") });
  expect(output.outputLimited).toBe(true);
});

// Kills: passing on the chunk that crosses the cap before the stderr held ahead of it.
test("held stderr is passed on before the chunk that crosses the cap", async () => {
  const pipes = openChild();
  let received = "";
  let calls = 0;
  let discarded = "";
  const output = outputFor((_, bytes, rest = new Uint8Array()) => {
    calls += 1;
    received += Buffer.from(bytes).toString();
    discarded += Buffer.from(rest).toString();
  }, BURST.length + 3);
  output.attach(pipes.child);
  for (const text of [...BURST, "crossing"]) pipes.stderr.enqueue(Buffer.from(text));
  pipes.stdout.close();
  pipes.stderr.close();
  await settled(output);
  // Fewer calls than chunks: some of the burst was held when the last chunk arrived.
  expect(calls).toBeLessThan(BURST.length);
  expect({ received, discarded }).toEqual({ received: `${BURST.join("")}cro`, discarded: "ssing" });
});

// Kills: counting the small chunks of an earlier window, so that every later one is held.
test("a small chunk goes straight through again once a new window starts", async () => {
  let received = "";
  const held = Promise.withResolvers<undefined>();
  const batch = new OutputBatch(
    (bytes) => {
      received += Buffer.from(bytes).toString();
      if (bytes.byteLength > 1) held.resolve(undefined);
    },
    () => undefined,
  );
  for (const text of BURST) batch.push(Buffer.from(text));
  expect(received.length).toBeLessThan(BURST.length);
  await held.promise;
  expect(received).toBe(BURST.join(""));
  batch.push(Buffer.from("later"));
  expect(received).toBe(`${BURST.join("")}later`);
  batch.close();
});

// Kills: an uncaught or ignored sink error when the bytes were held before they were passed on.
test("a sink that fails on held output fails the exec", async () => {
  const pipes = openChild();
  let calls = 0;
  const output = outputFor((_, bytes) => {
    calls += 1;
    if (bytes.byteLength > 1) throw new Error("sink closed");
  });
  output.attach(pipes.child);
  for (const text of BURST) pipes.stdout.enqueue(Buffer.from(text));
  await output.failure;
  const atFailure = calls;
  pipes.stdout.enqueue(Buffer.from("c"));
  pipes.stdout.close();
  pipes.stderr.close();
  expect(await output.drain(new FakeClock())).toBe(false);
  expect(calls).toBe(atFailure);
});

// Kills: passing the chunk that crosses the cap to a sink that has already failed on held output.
test("a sink that fails on held stderr is not called for the chunk that crosses the cap", async () => {
  const pipes = openChild();
  let calls = 0;
  const output = outputFor((_, bytes) => {
    calls += 1;
    if (bytes.byteLength > 1) throw new Error("sink closed");
  }, BURST.length + 3);
  output.attach(pipes.child);
  for (const text of BURST) pipes.stderr.enqueue(Buffer.from(text));
  await output.failure;
  const atFailure = calls;
  pipes.stderr.enqueue(Buffer.from("crossing!"));
  pipes.stdout.close();
  pipes.stderr.close();
  expect(await output.drain(new FakeClock())).toBe(false);
  expect(calls).toBe(atFailure);
  expect(output.outputLimited).toBe(true);
});

// Kills: yielding by chunk count alone, so that large chunks into a slow sink hold the event loop.
test("forwarding yields the event loop by the bytes passed on", async () => {
  const mib = 1024 * 1024;
  let sinceTurn = 0;
  let most = 0;
  const output = outputFor((_, bytes) => {
    sinceTurn += bytes.byteLength;
    most = Math.max(most, sinceTurn);
    Bun.sleepSync(1);
  });
  const { turns } = await turnsDuring(
    async () => {
      output.attach(child(repeated(31, 256 * 1024), []));
      await settled(output);
    },
    () => {
      sinceTurn = 0;
    },
  );
  expect(turns).toBeGreaterThanOrEqual(7);
  // The work of two turns may meet in one phase of the loop.
  expect(most).toBeLessThanOrEqual(2 * mib);
});

// Kills: small chunks that are always ready keeping the event loop, and with it a cancellation, waiting.
test("a stream of small chunks without end can be stopped", async () => {
  function* endless(): Generator<Uint8Array> {
    for (;;) yield Uint8Array.of(10);
  }
  let received = 0;
  const output = outputFor((_, bytes) => {
    received += bytes.byteLength;
  });
  output.attach(child([], endless()));
  await Bun.sleep(1);
  const clock = new FakeClock();
  const drained = output.drain(clock);
  clock.advance(100);
  expect(await drained).toBe(true);
  const atEnd = received;
  await Bun.sleep(20);
  expect(atEnd).toBeGreaterThan(0);
  expect(received).toBe(atEnd);
});
