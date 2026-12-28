import type { DependencyPreparer, ExecOptions, StructuredExecResult } from "@cell/executor";

import { CheckResultCache, runCachedCheck } from "@cell/executor";
import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";

import { FakeBackend, FakeClock } from "./fakes.js";

const MIB = 1024 * 1024;
const linux = { imageDigest: "sha256:" + "a".repeat(64), os: "linux", arch: "x64" } as const;

function unused(): Promise<never> {
  return Promise.reject(new Error("not used by the check cache"));
}

const detached: DependencyPreparer = {
  platform: linux,
  registryIdentity: "registry",
  registryOrigins: [],
  fetchPermitted: false,
  readInputs: unused,
  checkEntry: unused,
  discard: unused,
  suspend: unused,
  fill: unused,
  expose: unused,
  currentViews: () => null,
};

interface Child {
  readonly stdout?: AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  readonly outputMaxBytes: number;
}

async function* chunks(count: number, size: number, pauseEvery = 0): AsyncGenerator<Uint8Array> {
  for (let index = 0; index < count; index += 1) {
    if (pauseEvery > 0 && index % pauseEvery === 0) await Bun.sleep(6);
    yield new Uint8Array(size).fill(index % 251);
  }
}

function streamOf(source: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      const next = await iterator.next();
      if (next.done === true) controller.close();
      else controller.enqueue(next.value);
    },
  });
}

/** Runs a check in shadow mode; `ending` runs after the child's output and before the run ends. */
async function shadowRun(
  cache: CheckResultCache,
  child: Child,
  ending: () => void = () => undefined,
): Promise<StructuredExecResult> {
  const { outputMaxBytes } = child;
  const { unit } = new FakeBackend();
  const whole = async function* (): AsyncGenerator<Uint8Array> {
    yield* child.stderr;
    // What was read last is only free once the event loop has turned.
    await Bun.sleep(5);
    ending();
    unit.exit();
  };
  const options: ExecOptions = {
    unit: {
      spawn: () =>
        Promise.resolve({
          stdout: streamOf(child.stdout ?? chunks(0, 0)),
          stderr: streamOf(whole()),
          exited: unit.nextExit.promise,
        }),
      kill: () => Promise.resolve(),
      cleanup: () => Promise.resolve(),
      dependencies: detached,
      workspaceApplier: {
        inspect: unused,
        removeEntries: unused,
        installEntries: unused,
        inspectComplete: () => Promise.resolve([]),
      },
    },
    kind: "check",
    clock: new FakeClock(),
    signal: new AbortController().signal,
    limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 10, outputMaxBytes },
    args: {
      execId: "invocation",
      argv: ["tool"],
      cwd: ".",
      env: [],
      timeoutS: 5,
      outputMaxBytes,
      stdin: null,
    },
    allowedEnv: new Set(),
    isCredentialValue: () => false,
    stdout: () => undefined,
    stderr: () => undefined,
  };
  return await runCachedCheck(options, {
    cache,
    mode: "shadow",
    toolchain: { ...linux, bun: "1.4.3" },
    scope: "client",
  });
}

function store(): CheckResultCache {
  return new CheckResultCache({ maxEntries: 8, maxBytes: 16 * MIB });
}

function liveArrays(): number {
  Bun.gc(true);
  return heapStats().objectTypeCounts["Uint8Array"] ?? 0;
}

// Kills: keeping an object for every chunk of a check's stderr, past the output cap or below it.
test.each([
  { name: "past the output cap", outputMaxBytes: 10, count: 50_000, pauseEvery: 0 },
  // The pauses keep each chunk apart, so that the executor passes every one on by itself.
  { name: "below the output cap", outputMaxBytes: MIB, count: 5_000, pauseEvery: 50 },
])(
  "many small chunks $name leave no object each",
  async ({ count, outputMaxBytes, pauseEvery }) => {
    const before = liveArrays();
    let grown = Number.POSITIVE_INFINITY;
    const child = { stderr: chunks(count, 1, pauseEvery), outputMaxBytes };
    const run = await shadowRun(store(), child, () => {
      grown = liveArrays() - before;
    });
    expect(run).toMatchObject({ ok: true, outputLimited: count > outputMaxBytes });
    expect(grown).toBeLessThan(500);
  },
);

// Kills: holding on to a transcript that can no longer be recorded, once it is truncated or larger than the cache.
test.each([
  { name: "truncated", outputMaxBytes: 12 * MIB, mib: 13 },
  { name: "larger than the cache", outputMaxBytes: 64 * MIB, mib: 17 },
])("a transcript that is $name is let go during the run", async ({ outputMaxBytes, mib }) => {
  Bun.gc(true);
  const before = heapStats().extraMemorySize;
  let grown = Number.POSITIVE_INFINITY;
  const cache = store();
  await shadowRun(cache, { stderr: chunks(mib, MIB), outputMaxBytes }, () => {
    Bun.gc(true);
    grown = heapStats().extraMemorySize - before;
  });
  expect(grown).toBeLessThan(6 * MIB);
  expect(cache.size).toBe(0);
});

// Kills: losing, reordering or mixing up recorded bytes when a transcript grows over many chunks.
test("a transcript of many chunks on both channels is recorded whole", async () => {
  const cache = store();
  const keys: string[] = [];
  const set = cache.set.bind(cache);
  cache.set = (key, entry): boolean => {
    keys.push(key);
    return set(key, entry);
  };
  const child = { stdout: chunks(300, 7), stderr: chunks(300, 1_001), outputMaxBytes: MIB };
  expect((await shadowRun(cache, child)).ok).toBe(true);
  const recorded = cache.get(keys[0] ?? "");
  const expected = async (size: number): Promise<Buffer> =>
    Buffer.concat(await Array.fromAsync(chunks(300, size)));
  expect((await expected(7)).equals(recorded?.stdout ?? Buffer.of())).toBe(true);
  expect((await expected(1_001)).equals(recorded?.stderr ?? Buffer.of())).toBe(true);
});
