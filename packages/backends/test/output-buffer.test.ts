import { expect, test } from "bun:test";
import { join } from "node:path";
import { execPath } from "node:process";

import { collectStream } from "../src/linux/output-buffer.js";
import { runPodmanProcess, streamPodmanProcess } from "../src/linux/process.js";

const MIB = 1024 * 1024;

/** Well above the few milliseconds a paced collection needs, and below what one long step takes. */
const GAP_LIMIT_MS = 12;

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

// Kills: losing, repeating or reordering bytes where a chunk ends on, before or past the end of a
// segment, returning the unwritten rest of the last segment, or keeping a copied chunk's memory.
test("chunks of any size arrive in full and in order", async () => {
  const segment = 16 * 1024;
  const sizes = [0, 1, 7, 0, 63, 4096, segment, segment - 1, 3 * segment + 5, 2 * MIB + 9, 3];
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const whole = Uint8Array.from({ length: total }, (_, index) => (index * 31) % 251);
  let offset = 0;
  const chunks = sizes.map((size) => whole.slice(offset, (offset += size)));
  const collected = await collectStream(streamOf(chunks));
  expect(collected.byteLength).toBe(total);
  expect(collected.buffer.byteLength).toBe(total);
  expect(Buffer.compare(collected, whole)).toBe(0);
  expect(chunks.map((chunk) => chunk.byteLength)).toEqual(sizes.map(() => 0));
  expect([...(await collectStream(streamOf([whole.slice(0, segment)])))]).toEqual([
    ...whole.subarray(0, segment),
  ]);
  expect((await collectStream(streamOf([]))).byteLength).toBe(0);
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
  readonly medianGapMs: number;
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
    gapsMs: expect.any(Array) as number[],
    grownKiB: expect.any(Number) as number,
    intact: true,
  });
  const { gapsMs, grownKiB } = report as {
    readonly gapsMs: readonly number[];
    readonly grownKiB: number;
  };
  expect(gapsMs).toHaveLength(runs);
  const medianGapMs = gapsMs.toSorted((a, b) => a - b)[Math.floor(runs / 2)] ?? Infinity;
  return { grownBytes: grownKiB * 1024, medianGapMs };
}

// Kills: joining the output while all its segments are still held, or leaving each copied segment
// to the garbage collector or to the allocator, any of which holds the output about twice; or one
// lost or changed byte.
test.each(["stdout", "stderr"])(
  "a command's %s at the limit is held about once",
  async (stream) => {
    const bytes = 256 * MIB;
    expect((await collections(bytes, bytes, 1, stream)).grownBytes).toBeLessThan(1.5 * bytes);
  },
  60_000,
);

// Kills: reserving memory for the whole limit when the output is far below it, which costs a
// process that has collected before that much memory and one long step to fill it.
test.each(["stdout", "stderr"])(
  "a command's %s far below the limit costs memory in proportion to it, each time",
  async (stream) => {
    const { grownBytes, medianGapMs } = await collections(20 * MIB, 528 * MIB, 9, stream);
    expect(grownBytes).toBeLessThan(160 * MIB);
    expect(medianGapMs).toBeLessThan(GAP_LIMIT_MS);
  },
  60_000,
);

// Kills: joining the output in one step, or into a buffer the runtime fills with zeroes first; or
// reading a stream that always has more to give without yielding. The median allows for a run that
// another process held up.
test.each(["stdout", "stderr"])(
  "collecting a command's %s at the largest limit repeatedly leaves the event loop free",
  async (stream) => {
    const bytes = 528 * MIB;
    expect((await collections(bytes, bytes, 9, stream)).medianGapMs).toBeLessThan(GAP_LIMIT_MS);
  },
  60_000,
);
