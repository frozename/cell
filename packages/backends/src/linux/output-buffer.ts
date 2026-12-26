/// <reference lib="es2024.arraybuffer" />

const GROWTH = 8;

/**
 * The size of a buffer that must now hold `needed` bytes of at most `limit`. A buffer is either
 * the whole limit or at most an eighth of it, so growing never copies more than that eighth and
 * never holds two large buffers at once. Pages of a new buffer that are never written cost
 * address space rather than memory.
 */
export function grownCapacity(needed: number, limit: number): number {
  const grown = needed * GROWTH;
  return grown * GROWTH > limit ? limit : grown;
}

/**
 * Frees the memory of a chunk nothing will read again. Left to garbage collection, which runs
 * less often the more memory a process holds, the read chunks of a large output would add up to
 * about another copy of it.
 */
export function releaseChunk(chunk: Uint8Array): void {
  if (chunk.buffer instanceof ArrayBuffer) chunk.buffer.transfer(0);
}

/**
 * Collects a stream of at most `limit` bytes into one contiguous buffer as its chunks arrive. A
 * chunk must own its buffer, which is freed once copied.
 */
export async function collectStream(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  let buffer = new Uint8Array();
  let length = 0;
  for await (const chunk of stream) {
    const needed = length + chunk.byteLength;
    if (needed > buffer.byteLength) {
      const grown = new Uint8Array(grownCapacity(needed, limit));
      grown.set(buffer.subarray(0, length));
      buffer = grown;
    }
    buffer.set(chunk, length);
    releaseChunk(chunk);
    length = needed;
  }
  return buffer.subarray(0, length);
}
