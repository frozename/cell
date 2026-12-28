/** Chunks from this size on are passed through; smaller ones may be joined. */
const DIRECT_BYTES = 16 * 1024;
const BATCH_BYTES = 64 * 1024;
/** How many small chunks go straight through in one window, so that ordinary output never waits. */
const WINDOW_CHUNKS = 64;
/** How long a window lasts, and so how long a small chunk is held at most. */
const WINDOW_MS = 5;

/**
 * Passes one output channel on in order and unchanged. Chunks go through at once until many small
 * ones follow each other closely; those are joined, so that the number of `emit` calls follows the
 * bytes and the elapsed time, not the number of chunks. `emit` may keep what it is given. A throw
 * from it reaches the caller of `push` or `flush`; one that has no such caller goes to `onFailure`,
 * and nothing is passed on after it.
 */
export class OutputBatch {
  private readonly emit: (bytes: Uint8Array) => void;
  private readonly onFailure: () => void;
  private buffer: Uint8Array | undefined;
  private length = 0;
  private passed = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(emit: (bytes: Uint8Array) => void, onFailure: () => void) {
    this.emit = emit;
    this.onFailure = onFailure;
  }

  /** Whether later chunks are dropped, after `close` or a failure to pass on held ones. */
  get isClosed(): boolean {
    return this.closed;
  }

  push(bytes: Uint8Array): void {
    if (this.closed) return;
    if (bytes.byteLength >= DIRECT_BYTES) {
      this.flush();
      this.emit(bytes);
      return;
    }
    this.openWindow();
    if (this.passed < WINDOW_CHUNKS) {
      this.passed += 1;
      this.emit(bytes);
      return;
    }
    if (this.length + bytes.byteLength > BATCH_BYTES) this.flush();
    this.buffer ??= new Uint8Array(BATCH_BYTES);
    this.buffer.set(bytes, this.length);
    this.length += bytes.byteLength;
  }

  flush(): void {
    if (this.buffer === undefined || this.length === 0) return;
    const joined = this.buffer.slice(0, this.length);
    this.length = 0;
    this.emit(joined);
  }

  /** Passes on what is held. Later chunks are dropped. */
  close(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.closed = true;
    this.settle();
    this.buffer = undefined;
  }

  private settle(): void {
    try {
      this.flush();
    } catch {
      this.closed = true;
      this.onFailure();
    }
  }

  private openWindow(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.passed = 0;
      this.settle();
    }, WINDOW_MS);
  }
}
