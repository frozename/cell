import { setImmediate } from "node:timers/promises";

import type { ExecClock, ExecOptions, IsolationChild } from "./types.js";

const DRAIN_MS = 100;
const LF = 0x0a;
const encoder = new TextEncoder();
const sshPrefixes = ["\\", "@@SANDBOX-", "sandbox-exec: "].map((prefix) => encoder.encode(prefix));

type Sink = ExecOptions["stdout"];

class StderrLines {
  private readonly write: Sink;
  private marker: Uint8Array | undefined;
  private matched = 0;
  private atStart = true;

  constructor(write: Sink) {
    this.write = write;
  }

  get needsSeparator(): boolean {
    return !this.atStart;
  }

  private consumePrefix(bytes: Uint8Array): number {
    let index = 0;
    while (index < bytes.length && this.atStart) {
      const byte = bytes[index];
      // Each SSH prefix starts with a different byte, so there is at most one candidate.
      const marker = this.marker ?? sshPrefixes.find((prefix) => prefix[0] === byte);
      if (marker === undefined || byte !== marker[this.matched]) {
        this.finish();
        break;
      }
      this.marker = marker;
      this.matched += 1;
      index += 1;
      if (this.matched === marker.length) {
        this.write(Uint8Array.of(0x5c));
        this.finish();
      }
    }
    return index;
  }

  private writePart(bytes: Uint8Array, endsLine: boolean): void {
    const consumed = this.atStart ? this.consumePrefix(bytes) : 0;
    if (consumed < bytes.length) {
      this.write(bytes.subarray(consumed));
      this.atStart = false;
    }
    this.atStart ||= endsLine;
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
    if (this.marker !== undefined) {
      this.write(this.marker.slice(0, this.matched));
      this.marker = undefined;
      this.matched = 0;
      this.atStart = false;
    }
  }
}

export class ExecOutput {
  private readonly options: ExecOptions;
  private readonly stderr: StderrLines;
  private readonly failed = Promise.withResolvers<undefined>();
  private readonly cancelReads: (() => void)[] = [];
  private draining = Promise.resolve();
  private remaining: number;
  private sealed = false;
  private broken = false;

  constructor(options: ExecOptions) {
    this.options = options;
    this.remaining = options.args.outputMaxBytes;
    this.stderr = new StderrLines(options.stderr);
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
      this.read(child.stdout, this.options.stdout),
      this.read(
        child.stderr,
        (bytes) => {
          this.stderr.push(bytes);
        },
        () => {
          this.stderr.finish();
        },
      ),
    ]).then(() => undefined);
  }

  private forward(chunk: Uint8Array, write: Sink): void {
    const count = Math.min(chunk.length, this.remaining);
    if (count === 0) {
      return;
    }
    this.remaining -= count;
    write(chunk.subarray(0, count));
    if (this.remaining === 0) {
      this.stderr.finish();
    }
  }

  private async read(
    stream: ReadableStream<Uint8Array>,
    write: Sink,
    onEnd?: () => void,
  ): Promise<void> {
    try {
      const reader = stream.getReader();
      this.cancelReads.push(() => {
        void reader.cancel().catch(() => undefined);
      });
      let chunks = 0;
      for (let item = await reader.read(); !item.done && !this.sealed; item = await reader.read()) {
        this.forward(item.value, write);
        chunks += 1;
        if (chunks % 32 === 0) {
          // An always-readable pipe must not monopolize the event loop past a deadline.
          await setImmediate();
        }
      }
      if (!this.sealed) {
        onEnd?.();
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
    this.stderr.finish();
    return !this.broken;
  }

  protocol(write: string): void {
    this.options.stderr(encoder.encode(write));
  }

  finish(): void {
    if (this.stderr.needsSeparator) {
      this.protocol("\n");
    }
    if (this.remaining === 0) {
      this.protocol("@@SANDBOX-OUTPUT-LIMIT@@\n");
    }
  }
}
