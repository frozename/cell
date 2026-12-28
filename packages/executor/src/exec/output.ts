import type { ExecClock, ExecOptions, IsolationChild } from "./types.js";

import { WorkPacer } from "../workspace/work-pacer.js";
import { OutputBatch } from "./output-batch.js";

const DRAIN_MS = 100;

type Channel = "stdout" | "stderr";

export class ExecOutput {
  private readonly options: ExecOptions;
  private readonly failed = Promise.withResolvers<undefined>();
  private readonly cancelReads: (() => void)[] = [];
  private readonly batches: Readonly<Record<Channel, OutputBatch>>;
  private draining = Promise.resolve();
  private remaining: number;
  private sealed = false;
  private broken = false;

  constructor(options: ExecOptions) {
    this.options = options;
    this.remaining = options.args.outputMaxBytes;
    const batch = (channel: Channel): OutputBatch =>
      new OutputBatch(
        (bytes) => {
          options[channel](bytes);
        },
        () => {
          this.fail();
        },
      );
    this.batches = { stdout: batch("stdout"), stderr: batch("stderr") };
  }

  private fail(): void {
    this.broken = true;
    this.failed.resolve(undefined);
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

  private forward(bytes: Uint8Array, channel: Channel): void {
    // The cap is shared in order of arrival, whenever the bytes are then passed on.
    const count = Math.min(bytes.length, this.remaining);
    this.remaining -= count;
    if (channel === "stderr" && count < bytes.length) {
      this.batches.stderr.flush();
      if (!this.batches.stderr.isClosed)
        this.options.stderr(bytes.subarray(0, count), bytes.subarray(count));
    } else if (count > 0) {
      this.batches[channel].push(bytes.subarray(0, count));
    }
  }

  private async read(stream: ReadableStream<Uint8Array>, channel: Channel): Promise<void> {
    // An always-readable pipe must not monopolize the event loop past a deadline.
    const pacer = new WorkPacer(() => undefined);
    try {
      const reader = stream.getReader();
      this.cancelReads.push(() => {
        void reader.cancel().catch(() => undefined);
      });
      for (let item = await reader.read(); !item.done && !this.sealed; item = await reader.read()) {
        this.forward(item.value, channel);
        await pacer.spend(item.value.byteLength);
      }
    } catch {
      this.fail();
    }
    this.batches[channel].close();
  }

  async drain(clock: ExecClock): Promise<boolean> {
    const expired = Promise.withResolvers<undefined>();
    const cancel = clock.schedule(DRAIN_MS, () => {
      expired.resolve(undefined);
    });
    await Promise.race([this.draining, expired.promise]);
    cancel();
    this.batches.stdout.close();
    this.batches.stderr.close();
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
