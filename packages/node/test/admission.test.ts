import { expect, test } from "bun:test";

import type { AdmissionEvaluation } from "../src/admission.js";

import { evaluate } from "../src/admission.js";

// Kills: treating zero CPU quota as unlimited.
test("zero CPU quota refuses a positive grant", () => {
  expect(
    evaluate({
      pool: { memGiB: 4, usedGiB: 0, cpuQuotaPct: 0, slots: { used: 0, total: 1 } },
      grantedCpuPct: 0,
      requestedResources: { memGiB: 1, cpuPct: 1, pids: 1, timeoutS: 1, outputMaxBytes: 1 },
      higherPriorityPending: false,
      effectivePriority: 0,
      unmeasuredCommitmentsGiB: 0,
      measurements: { load1: 0, hostMemoryAvailableGiB: 4, swapPct: 0, guardBand: "open" },
      thresholds: { hostMemoryReserveGiB: 1, maxLoad1: 1, maxSwapPct: 1 },
      activeLeaseCount: 0,
      activeLeaseLimit: 1,
    }),
  ).toBe("CpuQuotaExhausted");
});

function baseline(): AdmissionEvaluation {
  return {
    pool: { memGiB: 4, usedGiB: 1, cpuQuotaPct: 100, slots: { used: 0, total: 1 } },
    grantedCpuPct: 50,
    requestedResources: { memGiB: 1, cpuPct: 50, pids: 1, timeoutS: 1, outputMaxBytes: 1 },
    higherPriorityPending: false,
    effectivePriority: 2,
    unmeasuredCommitmentsGiB: 1,
    measurements: { load1: 2, hostMemoryAvailableGiB: 3, swapPct: 20, guardBand: "open" },
    thresholds: {
      hostMemoryReserveGiB: 1,
      maxLoad1: 2,
      maxSwapPct: 20,
      minDiskGiB: 2,
      minInodesPct: 10,
      requireAc: true,
      maxThermal: "fair",
    },
    hostFacts: { freeDiskGiB: 2, freeInodesPct: 10, onAc: true, thermal: "fair" },
    activeLeaseCount: 0,
    activeLeaseLimit: 1,
  };
}

// Kills: changing inclusive resource and host gate boundaries or their refusal ordering.
test("ordered gates respect their boundaries", () => {
  const b = baseline();
  expect(evaluate(b)).toBeNull();
  expect(evaluate({ ...b, pool: { ...b.pool, usedGiB: 3.01 }, grantedCpuPct: 51 })).toBe(
    "PoolMemoryExhausted",
  );
  expect(evaluate({ ...b, grantedCpuPct: 51, higherPriorityPending: true })).toBe(
    "CpuQuotaExhausted",
  );
  expect(evaluate({ ...b, higherPriorityPending: true, measurements: null })).toBe(
    "ConcurrencyCap",
  );
  expect(evaluate({ ...b, pool: { ...b.pool, slots: { total: 1, used: 1 } } })).toBe(
    "ConcurrencyCap",
  );
  expect(evaluate({ ...b, unmeasuredCommitmentsGiB: 1.01 })).toBe("HostMemoryHeadroomLow");
  const m = b.measurements;
  if (m === null) throw new Error("missing measurements");
  expect(evaluate({ ...b, measurements: { ...m, load1: 2.01, swapPct: 21 } })).toBe("LoadHigh");
  expect(evaluate({ ...b, measurements: { ...m, swapPct: 20.01 } })).toBe("SwapHigh");
  const h = b.hostFacts;
  if (h === undefined) throw new Error("missing facts");
  expect(evaluate({ ...b, hostFacts: { ...h, freeDiskGiB: 1.99, freeInodesPct: 0 } })).toBe(
    "DiskLow",
  );
  expect(evaluate({ ...b, hostFacts: { ...h, freeInodesPct: 9.99, onAc: false } })).toBe(
    "InodesLow",
  );
  expect(evaluate({ ...b, hostFacts: { ...h, onAc: false, thermal: "critical" } })).toBe(
    "OnBattery",
  );
  expect(evaluate({ ...b, hostFacts: { ...h, thermal: "serious" } })).toBe("ThermalHigh");
  expect(evaluate({ ...b, measurements: { ...m, guardBand: "closed" }, activeLeaseCount: 1 })).toBe(
    "InferenceGuardClosed",
  );
  expect(
    evaluate({ ...b, measurements: { ...m, guardBand: "throttled" }, effectivePriority: 1 }),
  ).toBe("InferenceGuardClosed");
  expect(
    evaluate({ ...b, measurements: { ...m, guardBand: "throttled" }, effectivePriority: 2 }),
  ).toBeNull();
  expect(evaluate({ ...b, activeLeaseCount: 1 })).toBe("ClientQuotaExceeded");
  expect(evaluate({ ...b, measurements: null })).toBe("HostMemoryHeadroomLow");
});

// Kills: changing the pool-memory inequality to refuse an exact-capacity grant.
test("pool memory admits exact capacity and refuses the next GiB", () => {
  const b = baseline();
  expect(evaluate({ ...b, pool: { ...b.pool, usedGiB: 3 } })).toBeNull();
  expect(evaluate({ ...b, pool: { ...b.pool, usedGiB: 4 } })).toBe("PoolMemoryExhausted");
});

// Kills: treating missing host facts as permission to bypass configured gates.
test("configured host gates fail closed without facts", () => {
  const { hostFacts: _, ...b } = baseline();
  expect(evaluate(b)).toBe("DiskLow");
});

// Kills: running the pending-priority lookup before the pool memory and CPU gates, or ignoring its result.
test("a pending-priority lookup runs only after the earlier pool gates pass", () => {
  let calls = 0;
  const lookup = (): boolean => {
    calls++;
    return true;
  };
  const b = baseline();
  expect(evaluate({ ...b, grantedCpuPct: 51, higherPriorityPending: lookup })).toBe(
    "CpuQuotaExhausted",
  );
  expect(calls).toBe(0);
  expect(evaluate({ ...b, pool: { ...b.pool, usedGiB: 4 }, higherPriorityPending: lookup })).toBe(
    "PoolMemoryExhausted",
  );
  expect(calls).toBe(0);
  expect(evaluate({ ...b, higherPriorityPending: lookup })).toBe("ConcurrencyCap");
  expect(calls).toBe(1);
});
