import { heapStats } from "bun:jsc";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath } from "node:process";

import { collectStream } from "../src/linux/output-buffer.js";
import { runPodmanProcess, streamPodmanProcess } from "../src/linux/process.js";

const MIB = 1024 * 1024;

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/**
 * A stream that always has its next chunk ready. The runtime is not told how large the chunks
 * are, since each is grown after it was created, so what it knows of comes from the collector.
 */
function readyStream(count: number, size: number): ReadableStream<Uint8Array> {
  let left = count;
  return new ReadableStream<Uint8Array>({
    pull(controller): void {
      const buffer = new ArrayBuffer(0, { maxByteLength: size });
      buffer.resize(size);
      controller.enqueue(new Uint8Array(buffer));
      left -= 1;
      if (left === 0) controller.close();
    },
  });
}

/** Bytes in chunks of the given sizes, and all of them in one array. */
function chunksOf(sizes: readonly number[]): { chunks: Uint8Array[]; whole: Uint8Array } {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const whole = Uint8Array.from({ length: total }, (_, index) => (index * 31) % 251);
  let offset = 0;
  return { chunks: sizes.map((size) => whole.slice(offset, (offset += size))), whole };
}

function reservedBytes({ buffer }: Uint8Array): number {
  if (!(buffer instanceof ArrayBuffer)) throw new Error("not an ArrayBuffer");
  return buffer.maxByteLength;
}

// Kills: losing, repeating or reordering bytes where the buffer grows, moves to a reservation or
// is full, returning a buffer longer than the output, or keeping a copied chunk's memory.
test("chunks of any size arrive in full and in order", async () => {
  const small = [0, 1, 7, 0, 63, 4096, 16 * 1024, 100_003];
  const large = [...small, MIB, 5 * MIB + 9, 3, 4 * MIB, 2 * MIB, 1];
  for (const sizes of [[], [0], [1], small, [MIB], [MIB, 1], [MIB - 1, 1, 1], large]) {
    const { chunks, whole } = chunksOf(sizes);
    for (const limit of [whole.byteLength, 528 * MIB]) {
      const given = chunks.map((chunk) => chunk.slice());
      const collected = await collectStream(streamOf(given), limit);
      expect(collected.byteLength).toBe(whole.byteLength);
      expect(collected.buffer.byteLength).toBe(whole.byteLength);
      expect(Buffer.compare(collected, whole)).toBe(0);
      expect(given.map((chunk) => chunk.byteLength)).toEqual(sizes.map(() => 0));
    }
  }
});

// Kills: reserving address space for an output of at most 1 MiB, as nearly every command's is,
// whether its limit is large, small or the default.
test("an output of at most 1 MiB comes in a plain buffer of its own size", async () => {
  for (const sizes of [[], [5], [5, 6, 7], [MIB - 1, 1]]) {
    const { chunks, whole } = chunksOf(sizes);
    const collected = await collectStream(streamOf(chunks), 528 * MIB);
    expect(reservedBytes(collected)).toBe(whole.byteLength);
  }
  const byDefault = await runPodmanProcess({
    argv: ["/bin/sh", "-c", `yes | head -c ${String(MIB + 1)}`],
    env: { PATH: "/usr/bin:/bin" },
  });
  expect(byDefault.outputLimitReached).toBe(true);
  expect(byDefault.stdout.byteLength).toBe(MIB);
  expect(reservedBytes(byDefault.stdout)).toBe(MIB);
});

// Kills: reserving more than the limit, or asking for a reservation the runtime refuses when the
// limit is higher than any buffer can be.
test.each([
  [3 * MIB, 3 * MIB],
  [Number.POSITIVE_INFINITY, 4096 * MIB],
])("an output over 1 MiB under a limit of %d is reserved %d bytes", async (limit, reserved) => {
  const { chunks, whole } = chunksOf([MIB, MIB, 9]);
  const collected = await collectStream(streamOf(chunks), limit);
  expect(Buffer.compare(collected, whole)).toBe(0);
  expect(reservedBytes(collected)).toBe(reserved);
});

// Kills: growing past the limit the caller set, for an output held in either kind of buffer.
test.each([10, 2 * MIB])("a stream longer than its limit of %d is refused", async (limit) => {
  const { chunks } = chunksOf([limit, 1]);
  const collected = collectStream(streamOf(chunks), limit);
  expect(await collected.catch((error: unknown) => error)).toBeInstanceOf(RangeError);
});

// Kills: growing the reservation to the whole limit at once, or in steps that follow the limit or
// the size reached rather than what was received.
test("a large output's buffer is at most 4 MiB ahead of what was received", async () => {
  const resize = spyOn(ArrayBuffer.prototype, "resize");
  try {
    const { chunks, whole } = chunksOf(Array.from({ length: 40 }, () => MIB / 2));
    const collected = await collectStream(streamOf(chunks), 528 * MIB);
    expect(collected.byteLength).toBe(whole.byteLength);
    const sizes = resize.mock.calls.map(([size]) => size / MIB);
    // Each step is taken when the next chunk does not fit; the last call ends the buffer.
    expect(sizes).toEqual([5, 9, 13, 17, 21, 20]);
  } finally {
    resize.mockRestore();
  }
});

// Kills: collecting a stream that always has more to give without yielding the event loop. Reads
// of a process's pipe yield by themselves, so only a stream in memory shows it.
test("collecting a stream that is always ready yields about once a MiB", async () => {
  let turns = 0;
  let turn = setImmediate(function count() {
    turns += 1;
    turn = setImmediate(count);
  });
  const collected = await collectStream(readyStream(1024, 64 * 1024), 64 * MIB);
  clearImmediate(turn);
  expect(collected.byteLength).toBe(64 * MIB);
  expect(turns).toBeGreaterThanOrEqual(60);
});

// Kills: returning the buffer object that was grown, whose growth the runtime does not count, so
// that finished outputs would not make it collect them.
test("the runtime counts the full size of a collected output", async () => {
  Bun.gc(true);
  const before = heapStats().extraMemorySize;
  const collected = await collectStream(readyStream(64, MIB), 528 * MIB);
  const counted = heapStats().extraMemorySize - before;
  // Something left over from before can be let go meanwhile. A buffer that is not counted misses
  // most of its 64 MiB.
  expect(counted).toBeGreaterThan(collected.byteLength - MIB);
});

// Kills: returning a buffer that something the output is handed to refuses, reads wrongly or reads
// past the end of, or that changes its size or content.
test("a large output is accepted wherever outputs go", async () => {
  const { chunks, whole } = chunksOf([MIB, 2 * MIB + 5]);
  const collected = await collectStream(streamOf(chunks), 528 * MIB);
  const part = collected.subarray(1001, 2 * MIB + 1);
  const expected = Buffer.from(whole.slice(1001, 2 * MIB + 1));
  const same = (bytes: Uint8Array): void => {
    expect(Buffer.compare(bytes, expected)).toBe(0);
  };
  const path = join(tmpdir(), `cell-output-${crypto.randomUUID()}`);

  same(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
  same(Buffer.concat([part]));
  same(Uint8Array.from(part));
  expect(new TextDecoder().decode(part)).toBe(new TextDecoder().decode(expected));
  expect(new DataView(part.buffer, part.byteOffset, part.byteLength).getUint32(8)).toBe(
    expected.readUInt32BE(8),
  );
  expect(createHash("sha256").update(part).digest("hex")).toBe(
    createHash("sha256").update(expected).digest("hex"),
  );
  same(await new Response(part).bytes());
  const echoed = await runPodmanProcess({
    argv: ["/bin/cat"],
    env: {},
    stdin: part,
    outputMaxBytes: 4 * MIB,
  });
  same(echoed.stdout);
  try {
    await Bun.write(path, part);
    same(await Bun.file(path).bytes());
  } finally {
    await rm(path, { force: true });
  }
  expect(collected.buffer.byteLength).toBe(whole.byteLength);
  expect(Buffer.compare(collected, whole)).toBe(0);
});

// Kills: resizing a collected output anywhere else, which would change it under every view of it.
test("only the collector resizes a buffer", async () => {
  const root = join(import.meta.dir, "..", "src");
  const resizing: string[] = [];
  for await (const path of new Bun.Glob("**/*.ts").scan(root))
    if (
      /\.(?:resize|transferToFixedLength)\(|\bmaxByteLength\b/u.test(
        await Bun.file(join(root, path)).text(),
      )
    )
      resizing.push(path);
  expect(resizing).toEqual(["linux/output-buffer.ts"]);
});

// Kills: freeing a read's buffer while another read shares it. The collector frees each read once
// copied, so no two reads of the process may be parts of one buffer, however short and close.
test("many short writes on both streams arrive in full, each read in a buffer of its own", async () => {
  const lines = 200;
  const request = {
    argv: [
      "/bin/sh",
      "-c",
      `i=0; while [ $i -lt ${String(lines)} ]; do echo "out $i"; echo "err $i" >&2; ` +
        `[ $((i % 4)) -eq 0 ] && sleep 0.005; i=$((i + 1)); done`,
    ],
    env: { PATH: "/usr/bin:/bin" },
  };
  const written = (name: string): string =>
    Array.from({ length: lines }, (_, index) => `${name} ${String(index)}\n`).join("");

  const streamed = streamPodmanProcess(request);
  const [out, err] = await Promise.all([
    Array.fromAsync(streamed.stdout),
    Array.fromAsync(streamed.stderr),
  ]);
  const reads = [...out, ...err];
  expect(Math.min(out.length, err.length)).toBeGreaterThan(10);
  expect(new Set(reads.map((read) => read.buffer)).size).toBe(reads.length);
  expect(Buffer.concat(out).toString()).toBe(written("out"));
  expect((await streamed.exited).rc).toBe(0);

  const collected = await runPodmanProcess(request);
  expect(Buffer.from(collected.stdout).toString()).toBe(written("out"));
  expect(Buffer.from(collected.stderr).toString()).toBe(written("err"));
});

interface Collections {
  readonly grownBytes: number;
  /** The event loop's longest wait in the collection that held it up least. */
  readonly leastGapMs: number;
  /** The most earlier outputs still alive when a collection began. */
  readonly mostAlive: number;
  /** The most one collection raised the resident size above where it was when it began. */
  readonly mostOneRunBytes: number;
  /** What one step over the whole limit takes in the same process, just after the collections. */
  readonly stepMs: number;
}

/** Collects `bytes` of output `runs` times, with pauses, in one process of their own. */
async function collections(
  bytes: number,
  limit: number,
  runs: number,
  stream: string,
): Promise<Collections> {
  const child = Bun.spawn({
    cmd: [
      execPath,
      join(import.meta.dir, "collect-memory-child.ts"),
      ...[bytes, limit, runs].map(String),
      stream,
    ],
    stdout: "pipe",
    stderr: "inherit",
  });
  const report: unknown = JSON.parse(await new Response(child.stdout).text());
  expect(await child.exited).toBe(0);
  expect(report).toEqual({
    copiesMs: expect.any(Array) as number[],
    gapsMs: expect.any(Array) as number[],
    grownKiB: expect.any(Number) as number,
    intact: true,
    mostAlive: expect.any(Number) as number,
    runsGrownKiB: expect.any(Array) as number[],
  });
  const { copiesMs, gapsMs, grownKiB, mostAlive, runsGrownKiB } = report as {
    readonly copiesMs: readonly number[];
    readonly gapsMs: readonly number[];
    readonly grownKiB: number;
    readonly mostAlive: number;
    readonly runsGrownKiB: readonly number[];
  };
  expect(gapsMs).toHaveLength(runs);
  expect(runsGrownKiB).toHaveLength(runs);
  expect(copiesMs).toHaveLength(3);
  const stepMs = copiesMs.toSorted((a, b) => a - b)[1] ?? 0;
  return {
    grownBytes: grownKiB * 1024,
    leastGapMs: Math.min(...gapsMs),
    mostAlive,
    mostOneRunBytes: Math.max(...runsGrownKiB) * 1024,
    stepMs,
  };
}

// Kills: copying the collected output into another buffer at the end, or gathering it in parts that
// are joined, either of which can hold the output about twice; or one lost or changed byte.
test.each(["stdout", "stderr"])(
  "a command's %s at the limit is held about once",
  async (stream) => {
    const bytes = 256 * MIB;
    expect((await collections(bytes, bytes, 1, stream)).grownBytes).toBeLessThan(1.5 * bytes);
  },
  60_000,
);

// Kills: taking memory for the whole limit, rather than address space alone, when the output is
// far below it, which costs that much memory and one long step to fill it.
// The step is in every run, so the run that waited least shows it. The bound is a part of what such a
// step takes here and now, so a busy or slow machine moves both.
test.each(["stdout", "stderr"])(
  "a command's %s far below the limit costs memory in proportion to it, each time",
  async (stream) => {
    const { grownBytes, leastGapMs, stepMs } = await collections(20 * MIB, 528 * MIB, 9, stream);
    expect(grownBytes).toBeLessThan(160 * MIB);
    expect(leastGapMs).toBeLessThan(stepMs / 3);
  },
  60_000,
);

// Kills: copying the output in one step, holding it twice while it is collected, as a copy at the
// end or parts that are joined would, or holding finished outputs once they are handed back. The
// wait is bounded as above. The growth since the process began depends on when the allocator gives
// freed pages back, which differs between systems, so each collection is measured from where it
// began instead: pages an earlier output kept can only make a collection grow less, and the first
// collection has none to reuse. When the runtime collects a finished output is its own choice, so a
// few are alive at once and how many varies from run to run; outputs that are kept pass the bound.
test.each(["stdout", "stderr"])(
  "collecting a command's %s at the largest limit repeatedly leaves the event loop free and holds each output once",
  async (stream) => {
    const bytes = 528 * MIB;
    const runs = 27;
    const { leastGapMs, mostAlive, mostOneRunBytes, stepMs } = await collections(
      bytes,
      bytes,
      runs,
      stream,
    );
    expect(leastGapMs).toBeLessThan(stepMs / 3);
    expect(mostOneRunBytes).toBeLessThan(1.5 * bytes);
    expect(mostAlive).toBeLessThan(runs / 4);
  },
  120_000,
);
