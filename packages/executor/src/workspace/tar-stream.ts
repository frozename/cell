import type { WorkPacer } from "./work-pacer.js";

import { SyncQuota } from "./sync-errors.js";
import { rejectMalformedTar } from "./tar-fields.js";
import { maxArchiveWireBytes } from "./transfer-limits.js";

export const tarBlockBytes = 512;

/** Smallest buffer a streamed read starts with, unless the whole read is smaller. */
const minReadCapacity = 64 * 1024;

const zeros = new Uint8Array(64 * 1024);

/**
 * Single-use cursor over one source iterator. `ownedBytes` is the length of a complete body the
 * caller has given up; reads of it are views, and cannot ask for more than it holds.
 */
export class TarStream {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array(0);
  private readonly signal: AbortSignal | undefined;
  private readonly ownedBytes: number | undefined;
  private offset = 0;
  bytes = 0;

  constructor(source: AsyncIterable<Uint8Array>, signal?: AbortSignal, ownedBytes?: number) {
    this.signal = signal;
    this.ownedBytes = ownedBytes;
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async pull(): Promise<IteratorResult<Uint8Array>> {
    const signal = this.signal;
    if (signal === undefined) return await this.iterator.next();
    signal.throwIfAborted();
    let abort = (): void => undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      abort = (): void => {
        reject(new Error("Archive read aborted"));
      };
      signal.addEventListener("abort", abort, { once: true });
    });
    const next = async (): Promise<IteratorResult<Uint8Array>> => await this.iterator.next();
    try {
      return await Promise.race([next(), stopped]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private async refill(): Promise<boolean> {
    const result = await this.pull();
    if (result.done === true) return false;
    const chunk = result.value;
    if (!(chunk instanceof Uint8Array) || chunk.length === 0) rejectMalformedTar();
    this.bytes += chunk.length;
    if (this.bytes > maxArchiveWireBytes) throw new SyncQuota();
    this.chunk = chunk;
    this.offset = 0;
    return true;
  }

  private available(): number {
    return this.chunk.length - this.offset;
  }

  /** Refuses a declared length that the rest of an owned body cannot hold. */
  requireRemaining(length: number): void {
    if (this.ownedBytes === undefined) return;
    if (length > this.ownedBytes - this.bytes + this.available()) rejectMalformedTar();
  }

  // The length is only a claim until its bytes arrive, so the capacity follows the bytes received.
  private grow(full: Uint8Array, length: number): Uint8Array {
    const received = full.length + this.available();
    const grown = new Uint8Array(Math.min(length, Math.max(minReadCapacity, 2 * received)));
    if (full.length !== 0) grown.set(full);
    return grown;
  }

  async take(length: number): Promise<Uint8Array> {
    this.signal?.throwIfAborted();
    if (this.ownedBytes !== undefined && length <= this.available()) {
      const result = this.chunk.subarray(this.offset, this.offset + length);
      this.offset += length;
      return result;
    }
    let result: Uint8Array = new Uint8Array(0);
    let filled = 0;
    while (filled < length) {
      if (this.offset === this.chunk.length && !(await this.refill())) rejectMalformedTar();
      if (filled === result.length) result = this.grow(result, length);
      const count = Math.min(result.length - filled, this.available());
      result.set(this.chunk.subarray(this.offset, this.offset + count), filled);
      this.offset += count;
      filled += count;
    }
    return result;
  }

  /** Compares the rest with zeros in slices, not blocks, because a body can be mostly padding. */
  async readTrailingZeroBlocks(pacer: WorkPacer): Promise<void> {
    let length = 0;
    while (this.offset !== this.chunk.length || (await this.refill())) {
      const slice = this.chunk.subarray(this.offset, this.offset + zeros.length);
      if (Buffer.compare(slice, zeros.subarray(0, slice.length)) !== 0) rejectMalformedTar();
      this.offset += slice.length;
      length += slice.length;
      await pacer.spend(slice.length);
    }
    if (length % tarBlockBytes !== 0) rejectMalformedTar();
  }

  close(): void {
    // An async generator can queue return behind a stalled next. Cleanup must not delay termination.
    try {
      void Promise.resolve(this.iterator.return?.()).catch(() => undefined);
    } catch {
      // A cleanup failure must not replace the read result.
    }
  }
}
