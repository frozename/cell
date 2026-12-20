import { setImmediate } from "node:timers/promises";

import type { ExecClock, ExecOptions, IsolationChild } from "./types.js";

const DRAIN_MS = 100;
export class ExecOutput {
  private readonly options: ExecOptions;
  private readonly failed = Promise.withResolvers<undefined>();
  private readonly cancelReads: (() => void)[] = [];
  private draining = Promise.resolve();
  private remaining: number;
  private sealed = false;
  private broken = false;

  constructor(options: ExecOptions) {
    this.options = options;
    this.remaining = options.args.outputMaxBytes;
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
      this.read(child.stdout, "stdout"),
      this.read(child.stderr, "stderr"),
    ]).then(() => undefined);
  }

  private forward(bytes: Uint8Array, channel: "stdout" | "stderr"): void {
    const count = Math.min(bytes.length, this.remaining);
    this.remaining -= count;
    if (channel === "stderr" && count < bytes.length) {
      this.options.stderr(bytes.subarray(0, count), bytes.subarray(count));
    } else if (count > 0) {
      this.options[channel](bytes.subarray(0, count));
    }
  }

  private async read(
    stream: ReadableStream<Uint8Array>,
    channel: "stdout" | "stderr",
  ): Promise<void> {
    try {
      const reader = stream.getReader();
      this.cancelReads.push(() => {
        void reader.cancel().catch(() => undefined);
      });
      let chunks = 0;
      for (let item = await reader.read(); !item.done && !this.sealed; item = await reader.read()) {
        this.forward(item.value, channel);
        chunks += 1;
        if (chunks % 32 === 0) {
          // An always-readable pipe must not monopolize the event loop past a deadline.
          await setImmediate();
        }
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

  get outputLimited(): boolean {
    // The limit means the cap was reached, not that bytes were discarded.
    return this.remaining === 0;
  }
}
