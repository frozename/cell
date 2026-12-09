import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

// Kills: accepting embedder admission verdicts, out-of-range measurements or an undefined guard state.
test("admission gate inputs contain measurements only", () => {
  expect(contract).toHaveProperty("AdmissionGateInputsSchema");
  const open = { load1: 0, hostMemoryAvailableGiB: 3.5, swapPct: 0, guardBand: "open" };
  expect(contract.AdmissionGateInputsSchema.safeParse(open).success).toBe(true);
  expect(
    contract.AdmissionGateInputsSchema.safeParse({ ...open, swapPct: 100, guardBand: "throttled" })
      .success,
  ).toBe(true);
  for (const change of [
    { swapPct: 101 },
    { load1: -1 },
    { hostMemoryAvailableGiB: -1 },
    { guardBand: "blocked" },
    { reason: "LoadHigh" },
  ]) {
    expect(contract.AdmissionGateInputsSchema.safeParse({ ...open, ...change }).success).toBe(
      false,
    );
  }
  expect(contract.AdmissionRefusalSchema.options).toEqual([
    "PoolMemoryExhausted",
    "CpuQuotaExhausted",
    "ConcurrencyCap",
    "HostMemoryHeadroomLow",
    "LoadHigh",
    "SwapHigh",
    "DiskLow",
    "InodesLow",
    "OnBattery",
    "ThermalHigh",
    "InferenceGuardClosed",
    "ClientQuotaExceeded",
  ]);
});

// Kills: allowing an unpinned transport or different tRPC SSE profile, or exposing fleet placement policy.
test("the tRPC pin descriptor represents the fixed contract profile", () => {
  expect(contract).toHaveProperty("TrpcPinDescriptorSchema");
  const pin = {
    transport: "https",
    rpcVersion: 11,
    trackedSseVersion: "11.19.0",
    tlsPin: "leaf-public-key",
  };
  expect(contract.TrpcPinDescriptorSchema.safeParse(pin).success).toBe(true);
  for (const change of [
    { transport: "http" },
    { rpcVersion: 10 },
    { trackedSseVersion: "11.20.0" },
    { tlsPin: "certificate" },
    { candidates: [] },
  ]) {
    expect(contract.TrpcPinDescriptorSchema.safeParse({ ...pin, ...change }).success).toBe(false);
  }
});

// Kills: accepting a kind-incompatible selected flavour or adding placement information to a contract result.
test("node selection describes only the granted node and class", () => {
  expect(contract).toHaveProperty("NodeSelectionResultSchema");
  const selection = { node: "node", kind: "check", class: "check-m", flavour: "linux-container" };
  expect(contract.NodeSelectionResultSchema.safeParse(selection).success).toBe(true);
  expect(
    contract.NodeSelectionResultSchema.safeParse({ ...selection, flavour: "darwin-native" })
      .success,
  ).toBe(true);
  for (const change of [{ node: "" }, { flavour: "linux-guest" }, { rank: 0 }]) {
    expect(contract.NodeSelectionResultSchema.safeParse({ ...selection, ...change }).success).toBe(
      false,
    );
  }
});

const scoped = { at: 100, node: "node", client: "client", leaseId: "lease" };
const events = [
  { ...scoped, id: "z", type: "expire" },
  { ...scoped, at: 99, id: "a", type: "reap" },
  { ...scoped, id: "h", type: "oom" },
] as const;

// Kills: sorting by cursor or timestamp, replaying the cursor itself, or accepting duplicate or cross-client cursors.
test("event replay follows the retained per-client sequence, never cursor sort order", () => {
  expect(contract).toHaveProperty("SandboxEventSequenceSchema");
  expect(contract.replaySandboxEvents(events, "z")).toEqual(events.slice(1));
  expect(contract.replaySandboxEvents(events, "h")).toEqual([]);
  expect(contract.replaySandboxEvents(events)).toEqual([]);
  expect(() => contract.replaySandboxEvents(events, "missing")).toThrow(TypeError);
  for (const change of [{ id: "z" }, { client: "other" }, { node: "other" }]) {
    expect(
      contract.SandboxEventSequenceSchema.safeParse([events[0], { ...events[1], ...change }])
        .success,
    ).toBe(false);
  }
});

// Kills: skipping sync or release, moving prepare after exec, or repeating operation steps.
test("CLI attempts preserve operation order and clean up after a successful acquire", () => {
  expect(contract).toHaveProperty("CliStepSequenceSchema");
  const acquire = "sandbox.acquire";
  const sync = [acquire, "hello", "sync-plan", "sync-apply"];
  const release = "sandbox.release";
  for (const valid of [
    [acquire],
    [acquire, "hello", release],
    [...sync, "exec", release],
    [...sync, "prepare", "exec", release],
  ]) {
    expect(contract.CliStepSequenceSchema.safeParse(valid).success).toBe(true);
  }
  for (const invalid of [
    [...sync, "exec"],
    [acquire, "hello", "sync-apply", release],
    [...sync, "exec", "prepare", release],
    [...sync, "exec", "exec", release],
  ]) {
    expect(contract.CliStepSequenceSchema.safeParse(invalid).success).toBe(false);
  }
});
