import type { AcquireRequest, SandboxClass } from "@cell/contract";

import type { AdmissionCatalogue, AdmissionOptions, AdmissionScheduler } from "../src/admission.js";

import { AdmissionQueue } from "../src/admission.js";
import { grant } from "./fixtures.js";

export const selectedClass: SandboxClass = {
  id: "small",
  kind: "check",
  flavours: ["linux-container"],
  limits: { memGiB: 1, cpuPct: 10, pids: 1, timeoutS: 60, outputMaxBytes: 1 },
  maxTtlS: 60,
  network: { runtime: "none", prepare: "none" },
};

export const request: AcquireRequest = {
  client: "client",
  kind: "check",
  class: "small",
  tag: "test",
  ttlS: 100,
  priority: 2,
  preemptible: true,
  requirements: {},
  waitMs: 10,
};

export function catalogue(): AdmissionCatalogue {
  return {
    enabled: true,
    draining: false,
    classes: [selectedClass],
    flavours: [{ flavour: "linux-container", bun: ["1.4.3"] }],
  };
}

export class Scheduler implements AdmissionScheduler {
  time = 0;
  callbacks: { at: number; resolve: () => void }[] = [];
  now(): number {
    return this.time;
  }
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.callbacks.push({ at: this.time + ms, resolve });
    });
  }
  advance(time: number): void {
    this.time = time;
    const due = this.callbacks.filter(({ at }) => at <= time);
    this.callbacks = this.callbacks.filter(({ at }) => at > time);
    for (const { resolve } of due) resolve();
  }
  wake(): void {
    for (const { resolve } of this.callbacks.splice(0)) resolve();
  }
}

export function options(): AdmissionOptions {
  return {
    catalogue,
    snapshot: () => ({
      pool: { memGiB: 10, usedGiB: 0, cpuQuotaPct: 100, slots: { used: 0, total: 1 } },
      grantedCpuPct: 0,
      unmeasuredCommitmentsGiB: 0,
    }),
    gateInputs: () => ({ load1: 0, hostMemoryAvailableGiB: 10, swapPct: 0, guardBand: "open" }),
    thresholds: { hostMemoryReserveGiB: 1, maxLoad1: 1, maxSwapPct: 1 },
    priorityCap: () => 3,
    activeLeaseCount: () => 0,
    activeLeaseLimit: 1,
  };
}

type Setup = {
  state: {
    catalogue: AdmissionCatalogue;
    load: number;
    calls: number;
    invalid: boolean;
    throws: boolean;
    commits: number;
  };
  scheduler: Scheduler;
  queue: AdmissionQueue;
};

export function setup(
  overrides: Partial<AdmissionOptions> = {},
  useDefaultScheduler = false,
): Setup {
  const scheduler = new Scheduler();
  const state = {
    catalogue: catalogue(),
    load: 2,
    calls: 0,
    invalid: false,
    throws: false,
    commits: 0,
  };
  const config: AdmissionOptions = {
    ...options(),
    catalogue: () => state.catalogue,
    gateInputs: () => {
      state.calls++;
      if (state.throws) throw new Error("unavailable");
      return state.invalid
        ? {}
        : { load1: state.load, hostMemoryAvailableGiB: 10, swapPct: 0, guardBand: "open" };
    },
    ...(useDefaultScheduler ? {} : { scheduler }),
    ...overrides,
  };
  const { tag, workspaceKey, limits, ...lease } = grant;
  const queue = new AdmissionQueue(config, () => {
    state.commits++;
    return {
      kind: "granted",
      lease: {
        ...lease,
        grant: { tag, workspaceKey, limits },
        createdAtS: 100,
        expiresAtS: 110,
        lastActivityS: 100,
        state: "active",
        reason: null,
        cleanupPending: false,
        unitReplacementAtS: null,
      },
    };
  });
  return { state, scheduler, queue };
}
