/// <reference lib="es2024.arraybuffer" />

import { WorkPacer } from "@cell/executor";

const MIB = 1024 * 1024;

/** Nearly every command's output is far below this, and is never worth a reservation. */
const PLAIN_MAX_BYTES = MIB;
const GROWTH_BYTES = 4 * MIB;
/** The runtime creates no larger buffer and refuses to reserve more. */
const RUNTIME_MAX_BYTES = 4096 * MIB;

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
 * Gathers an output of unknown length. Up to `PLAIN_MAX_BYTES` it is a plain buffer that doubles.
 * A larger output moves once into a resizable buffer, which reserves address space for the whole
 * limit but takes memory only as it grows, in place. The output is therefore never held in parts
 * and never joined: a second copy would double what a large output takes, since a runtime may
 * keep the memory of freed parts for a while.
 */
class OutputBuffer {
  private bytes = new Uint8Array(new ArrayBuffer(0));
  private length = 0;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.min(limit, RUNTIME_MAX_BYTES);
  }

  append(chunk: Uint8Array): void {
    const length = this.length + chunk.byteLength;
    if (length > this.limit) throw new RangeError("output is longer than its limit");
    if (length > this.bytes.byteLength) this.grow(length);
    this.bytes.set(chunk, this.length);
    this.length = length;
  }

  /**
   * The output in a buffer of exactly its length. A resizable one keeps its reservation, which is
   * address space without memory, until it is released: fixing its length would copy it. It is
   * returned as a new object over the same memory because the runtime counts a buffer when it is
   * created and not when it grows. Finished outputs it had not counted would not make it collect
   * them, and would pile up.
   */
  finish(): Uint8Array {
    const { buffer } = this.bytes;
    if (!buffer.resizable) {
      if (this.length < buffer.byteLength) return this.bytes.slice(0, this.length);
      return new Uint8Array(buffer, 0, this.length);
    }
    buffer.resize(this.length);
    return new Uint8Array(buffer.transfer(), 0, this.length);
  }

  private grow(needed: number): void {
    const held = this.bytes.byteLength;
    if (needed <= PLAIN_MAX_BYTES) {
      this.moveTo(new ArrayBuffer(Math.min(Math.max(needed, 2 * held), PLAIN_MAX_BYTES)));
      return;
    }
    if (!this.bytes.buffer.resizable)
      this.moveTo(new ArrayBuffer(held, { maxByteLength: this.limit }));
    this.bytes.buffer.resize(Math.min(Math.max(needed, held + GROWTH_BYTES), this.limit));
  }

  /** The new view has no length of its own, so it follows a buffer that is resized. */
  private moveTo(buffer: ArrayBuffer): void {
    const next = new Uint8Array(buffer);
    next.set(this.bytes);
    releaseChunk(this.bytes);
    this.bytes = next;
  }
}

/**
 * Collects a stream of at most `limit` bytes into one contiguous buffer, yielding the event loop
 * as it goes. The memory held is in proportion to the bytes received, never to the limit. A chunk
 * must own its buffer, which is freed once copied. The result must not be resized: whatever reads
 * it shares its buffer.
 *
 * The buffer of a result over `PLAIN_MAX_BYTES` is resizable, as is that of every view of it, such
 * as the entries of a Git import. The runtime's `crypto.subtle.digest` and the callback forms of
 * `node:zlib`, such as `gzip`, refuse such a view, and a `structuredClone` of one reserves as much
 * address space again: hand these a copy made with `slice`.
 */
export async function collectStream(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  const pacer = new WorkPacer(() => undefined);
  const output = new OutputBuffer(limit);
  for await (const chunk of stream) {
    const received = chunk.byteLength;
    output.append(chunk);
    releaseChunk(chunk);
    await pacer.spend(received);
  }
  return output.finish();
}
