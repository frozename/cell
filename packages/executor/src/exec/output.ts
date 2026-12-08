import { neutralizeChildLine } from "@cell/contract";
import { setImmediate } from "node:timers/promises";

import type { ExecClock, ExecOptions, IsolationChild } from "./types.js";

const DRAIN_MS = 100;
const LF = 0x0a;
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

type Sink = ExecOptions["stdout"];

class ChildLines {
  // The longest marker prefix is "llamactl sandbox: ". Buffer only a prefix, not an unbounded line.
  private readonly prefix = new Uint8Array(18);
  private readonly write: Sink;
  private readonly control: boolean;
  private buffered = 0;
  private atStart = true;

  constructor(write: Sink, control: boolean) {
    this.write = write;
    this.control = control;
  }

  get needsSeparator(): boolean {
    return !this.atStart;
  }

  private writePrefix(): void {
    const bytes = this.prefix.slice(0, this.buffered);
    const text = decoder.decode(bytes);
    const neutralized = neutralizeChildLine(text);
    // SSH stderr escapes are removed by the receiver after it reads node-owned status lines.
    if (
      this.control &&
      (text.startsWith("\\") || text.startsWith("@@SANDBOX-") || text.startsWith("sandbox-exec: "))
    ) {
      this.write(Uint8Array.of(0x5c));
    } else if (neutralized !== text) {
      this.write(Uint8Array.of(0x20));
    }
    this.write(bytes);
    this.buffered = 0;
    this.atStart = false;
  }

  private writePart(bytes: Uint8Array, endsLine: boolean): void {
    let consumed = 0;
    if (this.atStart) {
      consumed = Math.min(bytes.length, this.prefix.length - this.buffered);
      this.prefix.set(bytes.subarray(0, consumed), this.buffered);
      this.buffered += consumed;
      if (this.buffered === this.prefix.length || endsLine) {
        this.writePrefix();
      }
    }
    if (consumed < bytes.length) {
      this.write(bytes.subarray(consumed));
    }
    this.atStart = endsLine || this.atStart;
  }

  push(bytes: Uint8Array): void {
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(LF, start);
      const end = lf === -1 ? bytes.length : lf + 1;
      this.writePart(bytes.subarray(start, end), lf !== -1);
      start = end;
    }
  }

  finish(): void {
    if (this.buffered > 0) {
      this.writePrefix();
    }
  }
}

export class ExecOutput {
  private readonly options: ExecOptions;
  private readonly stdout: ChildLines;
  private readonly stderr: ChildLines;
  private readonly failed = Promise.withResolvers<undefined>();
  private readonly cancelReads: (() => void)[] = [];
  private draining = Promise.resolve();
  private remaining: number;
  private sealed = false;
  private broken = false;

  constructor(options: ExecOptions) {
    this.options = options;
    this.remaining = options.args.outputMaxBytes;
    this.stdout = new ChildLines(options.stdout, false);
    this.stderr = new ChildLines(options.stderr, true);
  }

  get failure(): Promise<void> {
    return this.failed.promise;
  }

  attach(child: IsolationChild): void {
    if (this.sealed) {
      void child.stdout.cancel().catch(() => undefined);
      void child.stderr.cancel().catch(() => undefined);
      return;
    }
    this.draining = Promise.all([
      this.read(child.stdout, this.stdout),
      this.read(child.stderr, this.stderr),
    ]).then(() => undefined);
  }

  private forward(chunk: Uint8Array, lines: ChildLines): void {
    const count = Math.min(chunk.length, this.remaining);
    if (count === 0) {
      return;
    }
    this.remaining -= count;
    lines.push(chunk.subarray(0, count));
    if (this.remaining === 0) {
      this.stdout.finish();
      this.stderr.finish();
    }
  }

  private async read(stream: ReadableStream<Uint8Array>, lines: ChildLines): Promise<void> {
    try {
      const reader = stream.getReader();
      this.cancelReads.push(() => {
        void reader.cancel().catch(() => undefined);
      });
      let chunks = 0;
      for (let item = await reader.read(); !item.done && !this.sealed; item = await reader.read()) {
        this.forward(item.value, lines);
        chunks += 1;
        if (chunks % 32 === 0) {
          // An always-readable pipe must not monopolize the event loop past a deadline.
          await setImmediate();
        }
      }
      if (!this.sealed) {
        lines.finish();
      }
    } catch {
      this.broken = true;
      this.failed.resolve(undefined);
    }
  }

  async drain(clock: ExecClock): Promise<boolean> {
    const expired = Promise.withResolvers<undefined>();
    const cancel = clock.schedule(DRAIN_MS, () => {
      expired.resolve(undefined);
    });
    await Promise.race([this.draining, expired.promise]);
    cancel();
    this.sealed = true;
    // Some backends cannot guarantee that cancelling a read settles the underlying pipe.
    for (const stop of this.cancelReads) {
      stop();
    }
    return !this.broken;
  }

  protocol(write: string): void {
    this.options.stderr(encoder.encode(write));
  }

  finish(): void {
    this.stdout.finish();
    this.stderr.finish();
    if (this.stderr.needsSeparator) {
      this.protocol("\n");
    }
    if (this.remaining === 0) {
      this.protocol("@@SANDBOX-OUTPUT-LIMIT@@\n");
    }
  }
}
