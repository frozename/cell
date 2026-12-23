import type { Flavour } from "@cell/contract";
import type {
  BackendProbe,
  ExecClock,
  IsolationBackend,
  IsolationExit,
  IsolationLeaseOptions,
  IsolationSpawnOptions,
  IsolationUnit,
} from "@cell/executor";

import { WorkspaceQuotaBreach } from "@cell/executor";

export class FakeClock implements ExecClock {
  readonly delays: number[] = [];
  private time = 0;
  private readonly alarms = new Map<() => void, number>();

  now(): number {
    return this.time;
  }

  schedule(ms: number, callback: () => void): () => void {
    this.delays.push(ms);
    this.alarms.set(callback, this.time + ms);
    return () => {
      this.alarms.delete(callback);
    };
  }

  advance(ms: number): void {
    this.time += ms;
    for (const [callback, at] of this.alarms) {
      if (at <= this.time) {
        this.alarms.delete(callback);
        callback();
      }
    }
  }
}

function pipe(): {
  stream: ReadableStream<Uint8Array>;
  controller: ReadableStreamDefaultController<Uint8Array>;
} {
  const pendingClose = Promise.withResolvers<undefined>();
  let writer: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      writer = controller;
    },
    cancel: (): Promise<undefined> => pendingClose.promise,
  });
  if (writer === undefined) {
    throw new Error("No pipe controller");
  }
  return { stream, controller: writer };
}

class FakeUnit implements IsolationUnit {
  readonly stdout = pipe();
  readonly stderr = pipe();
  readonly nextExit = Promise.withResolvers<IsolationExit>();
  readonly kills: (string | undefined)[] = [];
  readonly spawns: IsolationSpawnOptions[] = [];
  running = false;
  stallSpawn = false;
  stallKill = false;
  stallGroupKill = false;
  /** When set, spawn rejects with it instead of starting a child. */
  spawnFailure: Error | undefined;
  readonly spawning = Promise.withResolvers<undefined>();
  readonly killing = Promise.withResolvers<undefined>();
  readonly killingGroup = Promise.withResolvers<undefined>();

  async spawn(options: IsolationSpawnOptions): Promise<{
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exited: Promise<IsolationExit>;
  }> {
    this.spawns.push(options);
    if (this.spawnFailure !== undefined) throw this.spawnFailure;
    this.running = true;
    if (this.stallSpawn) {
      await this.spawning.promise;
    }
    return {
      stdout: this.stdout.stream,
      stderr: this.stderr.stream,
      exited: this.nextExit.promise,
    };
  }

  async kill(execId?: string): Promise<void> {
    this.kills.push(execId);
    if (execId !== undefined && this.stallGroupKill) {
      await this.killingGroup.promise;
    } else if (this.stallKill) {
      await this.killing.promise;
    }
    this.running = false;
  }

  cleanup(): Promise<void> {
    return Promise.resolve();
  }

  exit(rc = 0): void {
    this.running = false;
    this.nextExit.resolve({ rc, cpuS: 0.125, peakRssKiB: 42 });
  }

  /** Simulates a backend whose child was stopped by the lease workspace quota. */
  breachQuota(): void {
    this.running = false;
    this.nextExit.reject(new WorkspaceQuotaBreach());
  }

  closePipes(): void {
    this.stdout.controller.close();
    this.stderr.controller.close();
  }
}

export class FakeBackend implements IsolationBackend {
  readonly flavour: Flavour = "linux-container";
  readonly unit = new FakeUnit();

  probe(): Promise<BackendProbe> {
    return Promise.resolve({ available: true, detail: "ready" });
  }

  createLease(_options: IsolationLeaseOptions): Promise<FakeUnit> {
    return Promise.resolve(this.unit);
  }
}
