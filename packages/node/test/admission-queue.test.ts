import type { AcquireRequest, SandboxClass } from "@cell/contract";

import { expect, test } from "bun:test";

import type { AdmissionCatalogue, AdmissionOptions, AdmissionScheduler } from "../src/admission.js";

import { AdmissionQueue, eligibility } from "../src/admission.js";

const selected: SandboxClass = {
  id: "small",
  kind: "check",
  flavours: ["linux-container"],
  limits: { memGiB: 1, cpuPct: 10, pids: 1, timeoutS: 60, outputMaxBytes: 1 },
  maxTtlS: 60,
  network: { runtime: "none", prepare: "none" },
};
const request: AcquireRequest = {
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
function catalogue(): AdmissionCatalogue {
  return {
    enabled: true,
    draining: false,
    kinds: ["check"],
    classes: [selected],
    flavours: [{ flavour: "linux-container", os: "linux", bun: ["1.4.3"] }],
  };
}
class Scheduler implements AdmissionScheduler {
  time = 0;
  callbacks: (() => void)[] = [];
  now(): number {
    return this.time;
  }
  wait(_ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.callbacks.push(resolve);
    });
  }
  wake(): void {
    for (const callback of this.callbacks.splice(0)) callback();
  }
}
function setup(): {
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
} {
  const scheduler = new Scheduler();
  const state = {
    catalogue: catalogue(),
    load: 2,
    calls: 0,
    invalid: false,
    throws: false,
    commits: 0,
  };
  const options: AdmissionOptions = {
    catalogue: () => state.catalogue,
    snapshot: () => ({
      pool: { memGiB: 10, usedGiB: 0, cpuQuotaPct: 100, slots: { used: 0, total: 1 } },
      activeCpuPct: 0,
      unmeasuredCommitmentsGiB: 0,
    }),
    gateInputs: () => {
      state.calls++;
      if (state.throws) throw new Error("unavailable");
      return state.invalid
        ? {}
        : { load1: state.load, hostMemoryAvailableGiB: 10, swapPct: 0, guardBand: "open" };
    },
    thresholds: { hostMemoryReserveGiB: 1, maxLoad1: 1, maxSwapPct: 1 },
    scheduler,
    priorityCap: () => 3,
    clientCount: () => 0,
    clientLimit: 1,
    commit: () => {
      state.commits++;
    },
  };
  return { state, scheduler, queue: new AdmissionQueue(options) };
}

// Kills: changing eligibility precedence, allowing reserved kinds or skipping flavour, OS or Bun filtering.
test("eligibility refuses in contract order", () => {
  const c = catalogue();
  expect(eligibility(request, { ...c, enabled: false, draining: true, kinds: [] })).toEqual({
    reason: "SandboxDisabled",
  });
  expect(eligibility(request, { ...c, draining: true, kinds: [] })).toEqual({ reason: "Draining" });
  expect(eligibility({ ...request, kind: "agent" }, { ...c, kinds: ["agent"] })).toEqual({
    reason: "KindNotOffered",
  });
  expect(eligibility(request, { ...c, kinds: [] })).toEqual({ reason: "KindNotOffered" });
  expect(eligibility({ ...request, class: "missing" }, c)).toEqual({ reason: "ClassUnknown" });
  expect(
    eligibility(request, {
      ...c,
      classes: [{ ...selected, network: { runtime: "open", prepare: "none" } }],
    }),
  ).toEqual({ reason: "KindNotOffered" });
  expect(eligibility({ ...request, flavour: "darwin-native" }, c)).toEqual({
    reason: "FlavourUnavailable",
  });
  expect(eligibility({ ...request, requirements: { os: "darwin" } }, c)).toEqual({
    reason: "FlavourUnavailable",
  });
  expect(eligibility({ ...request, requirements: { bun: "1.0.0" } }, c)).toEqual({
    reason: "ToolchainMissing",
  });
});

// Kills: retaining stale measurements, omitting the TTL clamp or failing to commit a grant.
test("queued acquire rechecks measurements and grants before deadline", async () => {
  const { queue, state, scheduler } = setup();
  const pending = queue.acquire(request);
  expect(state.calls).toBe(1);
  state.load = 0;
  scheduler.time = 5;
  scheduler.wake();
  const result = await pending;
  expect(result).toMatchObject({ ttlS: 60, effectivePriority: 2 });
  expect(state.calls).toBe(2);
  expect(state.commits).toBe(1);
});

// Kills: failing to re-evaluate at the deadline or queueing an immediate acquire.
test("deadline and zero wait report the first current failure", async () => {
  const { queue, state, scheduler } = setup();
  expect(await queue.acquire({ ...request, waitMs: 0 })).toEqual({ reason: "LoadHigh" });
  const pending = queue.acquire(request);
  state.invalid = true;
  scheduler.time = 10;
  scheduler.wake();
  expect(await pending).toEqual({ reason: "HostMemoryHeadroomLow" });
  state.throws = true;
  expect(await queue.acquire({ ...request, waitMs: 0 })).toEqual({
    reason: "HostMemoryHeadroomLow",
  });
});

// Kills: granting a lower-priority request while a higher-priority request is pending.
test("pending priority blocks lower priority", async () => {
  const { queue, state, scheduler } = setup();
  const high = queue.acquire({ ...request, priority: 3 });
  state.load = 0;
  expect(await queue.acquire({ ...request, priority: 1, waitMs: 0 })).toEqual({
    reason: "ConcurrencyCap",
  });
  scheduler.wake();
  expect(await high).toMatchObject({ ttlS: 60 });
});

// Kills: leaving queued acquires pending after disabling or draining.
test("disabled and draining refuse queued requests", async () => {
  const { queue, state, scheduler } = setup();
  const first = queue.acquire(request);
  state.catalogue.enabled = false;
  state.catalogue.draining = true;
  scheduler.wake();
  expect(await first).toEqual({ reason: "SandboxDisabled" });
  state.catalogue.enabled = true;
  state.catalogue.draining = false;
  const second = queue.acquire(request);
  state.catalogue.draining = true;
  scheduler.wake();
  expect(await second).toEqual({ reason: "Draining" });
});
