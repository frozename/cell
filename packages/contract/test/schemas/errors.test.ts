import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

const invalidValues = [undefined, "other", { reason: "Draining", extra: true }];

// Kills: retaining obsolete admission dimensions or omitting the new fixed DEFER tokens.
test("refusal dimensions and fixed defer tokens follow the draft", () => {
  for (const value of ["PoolMemoryExhausted", "CpuQuotaExhausted", "HostMemoryHeadroomLow"]) {
    expect(contract.NodeSandboxRefusalSchema.safeParse(value).success).toBe(true);
    expect(contract.SandboxRefusalSchema.safeParse(value).success).toBe(true);
  }
  for (const value of ["PoolExhausted", "CpuSlotsExhausted", "NoMemoryHeadroom"]) {
    expect(contract.NodeSandboxRefusalSchema.safeParse(value).success).toBe(false);
    expect(contract.SandboxRefusalSchema.safeParse(value).success).toBe(false);
  }
  for (const value of ["repo_not_allowed", "toolchain_unsupported"]) {
    expect(contract.DeferReasonSchema.safeParse(value).success).toBe(true);
  }
});
const nodeRefusals = [
  "SandboxDisabled",
  "KindNotOffered",
  "ClassUnknown",
  "FlavourUnavailable",
  "ToolchainMissing",
  "PoolMemoryExhausted",
  "HostMemoryHeadroomLow",
  "CpuQuotaExhausted",
  "ConcurrencyCap",
  "LoadHigh",
  "SwapHigh",
  "DiskLow",
  "InodesLow",
  "OnBattery",
  "ThermalHigh",
  "InferenceGuardClosed",
  "ClientQuotaExceeded",
  "Draining",
] as const;
const refusals = [...nodeRefusals, "ContractMismatch"] as const;
const cases = [
  ["SandboxRefusalSchema", refusals, invalidValues],
  ["NodeSandboxRefusalSchema", nodeRefusals, [...invalidValues, "ContractMismatch"]],
  [
    "DeferReasonSchema",
    [
      ...refusals,
      "transport",
      "preempted",
      "client_error",
      "ssh",
      "disabled",
      "repo_not_allowed",
      "toolchain_unsupported",
    ],
    [...invalidValues, "lease_invalid"],
  ],
  [
    "DataPlaneErrorCodeSchema",
    ["reject", "lease_invalid", "quota", "unavailable", "tool_missing", "preempted"],
    [...invalidValues, "client_error"],
  ],
] as const;

// Kills: dropping or adding any error enum value, including client-only ContractMismatch on the node wire.
test.each(cases)("%s accepts exactly its documented enum values", (name, valid, invalid) => {
  const schema = contract[name];
  for (const value of valid) {
    const parsed: unknown = schema.safeParse(value);
    expect(parsed).toEqual({ success: true, data: value });
  }
  for (const value of invalid) {
    expect(schema.safeParse(value).success).toBe(false);
  }
});

// Kills: decoupling SSH exit from the code, or changing the common message rules for any code.
test("data-plane errors share the documented message rules", () => {
  for (const [sshExit, codes] of [
    [65, ["reject", "lease_invalid", "quota"]],
    [69, ["unavailable", "tool_missing", "preempted"]],
  ] as const) {
    for (const code of codes) {
      const value = {
        code,
        sshExit,
        message: "Operation refused",
      };
      const parsed: unknown = contract.DataPlaneErrorSchema.safeParse(value);
      expect(parsed).toEqual({
        success: true,
        data: value,
      });
      for (const invalid of [
        { ...value, message: undefined },
        { ...value, extra: 1 },
        { ...value, code: "transport" },
        { ...value, sshExit: sshExit === 65 ? 69 : 65 },
        { ...value, message: "" },
        { ...value, message: "bad\nline" },
        { ...value, message: "bad\rline" },
        { ...value, message: "bad\tcharacter" },
        { ...value, message: "bad\u007Fcharacter" },
        { ...value, message: "bad\u0085line" },
        { ...value, message: "bad\u2028line" },
        { ...value, message: "bad\u2029line" },
        { ...value, message: "bad@@line" },
      ]) {
        expect(contract.DataPlaneErrorSchema.safeParse(invalid).success).toBe(false);
      }
    }
  }
});

// Kills: allowing printable Unicode in data-plane error messages instead of printable ASCII only.
test("data-plane error messages admit only printable ASCII without marker delimiters", () => {
  const value = { code: "reject", sshExit: 65 };
  const schema = contract.DataPlaneErrorSchema;
  expect(schema.safeParse({ ...value, message: " " }).success).toBe(true);
  expect(schema.safeParse({ ...value, message: " Check @name ~ " }).success).toBe(true);
  for (const message of ["refusé", "😀", "bad@@marker", "", "line\n", "\u007F"]) {
    expect(schema.safeParse({ ...value, message }).success).toBe(false);
  }
});
