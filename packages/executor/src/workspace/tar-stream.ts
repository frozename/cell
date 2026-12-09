import { invalid } from "./tar-fields.js";

const limit = 536870912;

export class TarStream {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array(0);
  private readonly signal: AbortSignal | undefined;
  private offset = 0;
  private ended = false;
  bytes = 0;

  constructor(source: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
    this.signal = signal;
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async next(): Promise<void> {
    let abort = (): void => undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      abort = (): void => {
        reject(new Error("Aborted"));
      };
      this.signal?.addEventListener("abort", abort, { once: true });
    });
    try {
      const result = await Promise.race([this.iterator.next(), stopped]);
      if (result.done === true) {
        this.ended = true;
      } else {
        if (!(result.value instanceof Uint8Array)) invalid();
        this.bytes += result.value.length;
        if (this.bytes > limit) invalid();
        this.chunk = result.value;
        this.offset = 0;
      }
    } catch {
      invalid();
    } finally {
      this.signal?.removeEventListener("abort", abort);
    }
  }

  async take(length: number): Promise<Uint8Array>;
  async take(length: number, allowEnd: true): Promise<Uint8Array | undefined>;
  async take(length: number, allowEnd = false): Promise<Uint8Array | undefined> {
    const result = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      if (this.signal?.aborted === true) invalid();
      if (this.offset === this.chunk.length) {
        if (this.ended) {
          this.end(filled, allowEnd);
          return;
        }
        await this.next();
        continue;
      }
      const count = Math.min(length - filled, this.chunk.length - this.offset);
      result.set(this.chunk.subarray(this.offset, this.offset + count), filled);
      this.offset += count;
      filled += count;
    }
    return result;
  }

  private end(filled: number, allowEnd: boolean): undefined {
    if (filled === 0 && allowEnd) return undefined;
    return invalid();
  }

  async finish(): Promise<void> {
    for (;;) {
      const block = await this.take(512, true);
      if (block === undefined) return;
      if (block.some((byte) => byte !== 0)) invalid();
    }
  }
}
