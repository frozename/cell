import { expect, test } from "bun:test";

import type { AdmissionOptions } from "../src/admission.js";

import { catalogue, options, request, selectedClass, setup } from "./admission-fixtures.js";

const immediate = { ...request, waitMs: 0 };
const facts = { freeDiskGiB: 3, freeInodesPct: 5 };
const base = options();

// Kills: allowing any configured host gate to proceed without a host-facts provider.
test.each([
  { minDiskGiB: 0 },
  { minInodesPct: 0 },
  { requireAc: true },
  { maxThermal: "fair" },
] as const)("configured host threshold %o requires a provider", (threshold) => {
  expect(() => setup({ thresholds: { ...base.thresholds, ...threshold } })).toThrow(
    "Admission hostFacts provider is required",
  );
});

// Kills: skipping host-fact parsing or using a later configured gate when parsing fails.
test("invalid and throwing host facts refuse at the first configured host gate", async () => {
  const thresholds = { ...base.thresholds, minInodesPct: 1, requireAc: true };
  const invalid = setup({
    thresholds,
    gateInputs: base.gateInputs,
    hostFacts: () => ({ ...facts, freeInodesPct: Number.NaN }),
  });
  expect(await invalid.queue.acquire(immediate)).toEqual({ reason: "InodesLow" });
  const throwing = setup({
    thresholds,
    gateInputs: base.gateInputs,
    hostFacts: () => {
      throw new Error("unavailable");
    },
  });
  expect(await throwing.queue.acquire(immediate)).toEqual({ reason: "InodesLow" });
  expect(invalid.state.commits + throwing.state.commits).toBe(0);
});

// Kills: treating absent battery or thermal facts as passing when needed, or requiring them without a gate.
test("optional host facts are required only by their configured gate", async () => {
  const config = { gateInputs: base.gateInputs, hostFacts: (): unknown => facts };
  const ac = setup({
    ...config,
    thresholds: { ...base.thresholds, requireAc: true, maxThermal: "fair" },
  });
  expect(await ac.queue.acquire(immediate)).toEqual({ reason: "OnBattery" });
  const thermal = setup({ ...config, thresholds: { ...base.thresholds, maxThermal: "fair" } });
  expect(await thermal.queue.acquire(immediate)).toEqual({ reason: "ThermalHigh" });
  const disk = setup({ ...config, thresholds: { ...base.thresholds, minDiskGiB: 3 } });
  expect(await disk.queue.acquire(immediate)).toMatchObject({ kind: "granted" });
});

// Kills: reading host facts before load/swap gates or reading them without a configured threshold.
test("host facts are fetched only at the host-gate step", async () => {
  let calls = 0;
  const hostFacts = (): unknown => {
    calls += 1;
    return facts;
  };
  const disabled = setup({ hostFacts, gateInputs: base.gateInputs });
  expect(await disabled.queue.acquire(immediate)).toMatchObject({ kind: "granted" });
  const gated = setup({ hostFacts, thresholds: { ...base.thresholds, minDiskGiB: 4 } });
  expect(await gated.queue.acquire(immediate)).toEqual({ reason: "LoadHigh" });
  expect(calls).toBe(0);
  gated.state.load = 0;
  expect(await gated.queue.acquire(immediate)).toEqual({ reason: "DiskLow" });
  expect(calls).toBe(1);
});

// Kills: accepting non-finite/out-of-domain thresholds or unsafe, fractional or negative lease limits.
test("numeric configuration is checked before admission", () => {
  const invalid = [
    { hostMemoryReserveGiB: Number.NaN },
    { maxLoad1: Number.POSITIVE_INFINITY },
    { maxSwapPct: 101 },
    { minDiskGiB: -1 },
    { minInodesPct: Number.POSITIVE_INFINITY },
  ];
  for (const threshold of invalid) {
    expect(() =>
      setup({ thresholds: { ...base.thresholds, ...threshold }, hostFacts: (): unknown => facts }),
    ).toThrow("Invalid admission threshold");
  }
  for (const activeLeaseLimit of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    0.5,
    -1,
  ]) {
    expect(() => setup({ activeLeaseLimit })).toThrow("Invalid admission activeLeaseLimit");
  }
});

// Kills: using an invalid priority cap or bypassing a valid low cap under a throttled guard.
test("priority caps must be v1 priorities and affect the grant", async () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5, 4]) {
    const { queue, state } = setup({
      priorityCap: () => value as ReturnType<AdmissionOptions["priorityCap"]>,
    });
    expect(await queue.acquire(immediate)).toEqual({ kind: "failed", failure: "provider" });
    expect(state.commits).toBe(0);
  }
  const { queue } = setup({ priorityCap: () => 0, gateInputs: base.gateInputs });
  expect(await queue.acquire(immediate)).toMatchObject({ kind: "granted", effectivePriority: 0 });
  const throttled = setup({
    priorityCap: () => 1,
    gateInputs: () => ({
      load1: 0,
      hostMemoryAvailableGiB: 10,
      swapPct: 0,
      guardBand: "throttled",
    }),
  });
  expect(await throttled.queue.acquire(immediate)).toEqual({ reason: "InferenceGuardClosed" });
});

// Kills: accepting duplicate class IDs or backend flavours at construction.
test("construction rejects ambiguous catalogue entries", () => {
  const c = catalogue();
  expect(() =>
    setup({
      catalogue: () => ({ ...c, classes: [selectedClass, { ...selectedClass, kind: "build" }] }),
    }),
  ).toThrow("Duplicate admission catalogue class ID");
  expect(() =>
    setup({
      catalogue: () => ({
        ...c,
        flavours: [...c.flavours, { flavour: "linux-container", bun: [] }],
      }),
    }),
  ).toThrow("Duplicate admission catalogue flavour");
  expect(() =>
    setup({
      catalogue: () => ({
        ...c,
        classes: [{ ...selectedClass, flavours: ["linux-container", "linux-container"] }],
      }),
    }),
  ).toThrow("Duplicate admission class flavour");
});

// Kills: letting an exception or malformed accounting/grant limit bypass admission or leak as a rejected promise.
test("other providers fail closed", async () => {
  const broken = (): never => {
    throw new Error("unavailable");
  };
  let catalogueFailed = false;
  const configs: Partial<AdmissionOptions>[] = [
    { catalogue: () => (catalogueFailed ? broken() : catalogue()) },
    { snapshot: broken },
    { snapshot: () => ({ ...base.snapshot(), grantedCpuPct: Number.NaN }) },
    { priorityCap: broken },
  ];
  for (const config of configs) {
    catalogueFailed = false;
    const { queue, state } = setup({ ...config, gateInputs: base.gateInputs });
    catalogueFailed = true;
    expect(await queue.acquire(immediate)).toEqual({ kind: "failed", failure: "provider" });
    expect(state.commits).toBe(0);
  }
  for (const activeLeaseCount of [
    broken,
    (): number => -1,
    (): number => 0.5,
    (): number => Number.NaN,
  ]) {
    const { queue, state } = setup({ activeLeaseCount, gateInputs: base.gateInputs });
    expect(await queue.acquire(immediate)).toEqual({ reason: "ClientQuotaExceeded" });
    expect(state.commits).toBe(0);
  }
});

// Kills: skipping the measurement diagnostic or letting it override the actual refusal.
test("each measurement failure calls the diagnostic without replacing refusal", async () => {
  let diagnostics = 0;
  const { queue, state } = setup({
    onMeasurementError: () => {
      diagnostics += 1;
      throw new Error("diagnostic sink unavailable");
    },
  });
  expect(await queue.acquire(immediate)).toEqual({ reason: "LoadHigh" });
  expect(diagnostics).toBe(0);
  state.invalid = true;
  expect(await queue.acquire(immediate)).toEqual({ reason: "HostMemoryHeadroomLow" });
  state.throws = true;
  expect(await queue.acquire(immediate)).toEqual({ reason: "HostMemoryHeadroomLow" });
  expect(diagnostics).toBe(2);
});
