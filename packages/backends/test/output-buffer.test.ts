import { expect, test } from "bun:test";
import { join } from "node:path";
import { execPath } from "node:process";

import { collectStream, grownCapacity } from "../src/linux/output-buffer.js";

const MIB = 1024 * 1024;

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

// Kills: losing, repeating or reordering bytes when the buffer grows, returning its unused tail,
// or a buffer that cannot hold output of exactly its limit or of no limit at all.
test("chunks of any size arrive in full and in order", async () => {
  const sizes = [0, 1, 7, 0, 63, 64, 65, 1000, 4096, 3];
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const whole = Uint8Array.from({ length: total }, (_, index) => (index * 31) % 251);
  for (const limit of [total, total + 1, 64 * total, Number.POSITIVE_INFINITY]) {
    let offset = 0;
    const chunks = sizes.map((size) => whole.slice(offset, (offset += size)));
    expect(await collectStream(streamOf(chunks), limit)).toEqual(whole);
  }
  expect((await collectStream(streamOf([]), total)).byteLength).toBe(0);
});

// Kills: a growth step that copies most of the output at once, holding it twice and stalling the
// event loop for the copy, which is what growing by a fixed factor does when it ends at the limit.
test("growing never copies more than an eighth of the limit", () => {
  for (const limit of [4096, MIB, 528 * MIB]) {
    for (const first of [1, 100, 4095, 65_536].filter((size) => size <= limit)) {
      let capacity = grownCapacity(first, limit);
      expect(capacity).toBeGreaterThanOrEqual(first);
      while (capacity < limit) {
        expect(capacity).toBeLessThanOrEqual(limit / 8);
        const next = grownCapacity(capacity + 1, limit);
        expect(next).toBeGreaterThan(capacity);
        capacity = next;
      }
      expect(capacity).toBe(limit);
    }
  }
});

async function collectedMemory(bytes: number, stream: string): Promise<number> {
  const child = Bun.spawn({
    cmd: [execPath, join(import.meta.dir, "collect-memory-child.ts"), String(bytes), stream],
    stdout: "pipe",
    stderr: "inherit",
  });
  const report: unknown = JSON.parse(await new Response(child.stdout).text());
  expect(await child.exited).toBe(0);
  expect(report).toEqual({ intact: true, grownKiB: expect.any(Number) as number });
  return (report as { readonly grownKiB: number }).grownKiB * 1024;
}

// Kills: collecting the chunks first and joining them after, or leaving each copied chunk to the
// garbage collector, either of which holds the output about twice; or one lost or changed byte.
test.each(["stdout", "stderr"])(
  "a command's %s at the limit is held about once",
  async (stream) => {
    const bytes = 256 * MIB;
    expect(await collectedMemory(bytes, stream)).toBeLessThan(1.5 * bytes);
  },
  60_000,
);
