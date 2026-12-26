/// <reference lib="es2024.arraybuffer" />

import { WorkPacer } from "@cell/executor";

const MIN_SEGMENT_BYTES = 16 * 1024;
const MAX_SEGMENT_BYTES = 1024 * 1024;

/**
 * Frees the memory of a chunk nothing will read again. Left to garbage collection, which runs
 * less often the more memory a process holds, the read chunks of a large output would add up to
 * about another copy of it. The chunk must be the only view of its buffer in use: detaching the
 * buffer empties every other view of it.
 */
export function releaseChunk(chunk: Uint8Array): void {
  if (chunk.buffer instanceof ArrayBuffer) chunk.buffer.transfer(0);
}

/**
 * The buffer is resizable, though it never changes size, because the runtime gives such a buffer
 * a mapping of its own and unmaps it on release. A plain one would go back to the allocator,
 * which keeps its pages for a while, so the joined output would be held beside them.
 */
function newSegment(received: number): Uint8Array<ArrayBuffer> {
  const size = Math.min(Math.max(received, MIN_SEGMENT_BYTES), MAX_SEGMENT_BYTES);
  return new Uint8Array(new ArrayBuffer(size, { maxByteLength: size }));
}

/**
 * Joins segments into one buffer of exactly `length` bytes. All are full, except that the last
 * may have an unwritten rest. Each is freed once copied, so the output is held about once.
 */
async function joinSegments(
  segments: readonly Uint8Array[],
  length: number,
  pacer: WorkPacer,
): Promise<Uint8Array> {
  // A zeroed buffer in reused memory is filled in one uninterrupted step, which for a large
  // output takes about as long as copying it. The loop writes every byte of this one instead.
  const output = new Uint8Array(Buffer.allocUnsafeSlow(length).buffer);
  let offset = 0;
  for (const segment of segments) {
    const written = Math.min(segment.byteLength, length - offset);
    output.set(segment.subarray(0, written), offset);
    offset += written;
    releaseChunk(segment);
    await pacer.spend(written);
  }
  return output;
}

/**
 * Collects a stream into one contiguous buffer, yielding the event loop as it goes. The memory
 * held is in proportion to the bytes received, never to a limit the stream may stay far below. A
 * chunk must own its buffer, which is freed once copied.
 */
export async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const pacer = new WorkPacer(() => undefined);
  const segments: Uint8Array[] = [];
  let free = new Uint8Array();
  let length = 0;
  for await (const chunk of stream) {
    const received = chunk.byteLength;
    for (let offset = 0; offset < received;) {
      if (free.byteLength === 0) {
        free = newSegment(length);
        segments.push(free);
      }
      const part = chunk.subarray(offset, offset + free.byteLength);
      free.set(part);
      free = free.subarray(part.byteLength);
      offset += part.byteLength;
      length += part.byteLength;
    }
    releaseChunk(chunk);
    await pacer.spend(received);
  }
  return await joinSegments(segments, length, pacer);
}
