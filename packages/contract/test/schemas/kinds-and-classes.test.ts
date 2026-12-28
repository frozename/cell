import * as contract from "@cell/contract";
import { expect, spyOn, test } from "bun:test";

const limits = { memGiB: 0.5, cpuPct: 200, pids: 64, timeoutS: 60, outputMaxBytes: 256 };
const network = { runtime: "none", prepare: "none" };
const checkClass = {
  id: "check-m",
  kind: "check",
  flavours: ["linux-container", "darwin-native"],
  limits,
  maxTtlS: 900,
  network,
};

const cases = [
  ["SandboxKindSchema", "macos-ui", [undefined, "vm", { kind: "check" }]],
  ["FlavourSchema", "linux-guest", [undefined, "linux", { flavour: "linux-guest" }]],
  [
    "ResourcesSchema",
    limits,
    [
      { ...limits, pids: undefined },
      { ...limits, unit: "bytes" },
      { ...limits, memGiB: 0 },
      { ...limits, cpuPct: 0.5 },
      { ...limits, pids: Number.MAX_SAFE_INTEGER + 1 },
      { ...limits, timeoutS: 0 },
      { ...limits, outputMaxBytes: -1 },
    ],
  ],
  [
    "NetworkPolicySchema",
    network,
    [
      { runtime: "none" },
      { ...network, broker: false },
      { ...network, prepare: "open" },
      { ...network, runtime: "registry" },
    ],
  ],
  [
    "SandboxClassSchema",
    checkClass,
    [
      { ...checkClass, id: undefined },
      { ...checkClass, extra: true },
      { ...checkClass, kind: "test" },
      { ...checkClass, flavours: [] },
      { ...checkClass, flavours: ["darwin-native", "darwin-native"] },
      { ...checkClass, flavours: ["linux-guest"] },
      { ...checkClass, idleTtlS: 10 },
      { ...checkClass, maxTtlS: 901 },
      { ...checkClass, network: { ...network, runtime: "open" } },
      { ...checkClass, kind: "scratch", flavours: ["linux-container"], idleTtlS: 901 },
      { ...checkClass, kind: "terminal", flavours: ["linux-guest"], maxTtlS: 121 },
    ],
  ],
  [
    "SandboxClassSchema",
    {
      ...checkClass,
      kind: "scratch",
      flavours: ["linux-container"],
      maxTtlS: 7200,
      idleTtlS: 1800,
    },
    [
      { ...checkClass, kind: "scratch", flavours: ["linux-container"] },
      {
        ...checkClass,
        kind: "scratch",
        flavours: ["linux-container"],
        maxTtlS: 7200,
        idleTtlS: 1801,
      },
    ],
  ],
  [
    "ToolchainsSchema",
    { bun: ["1.2.3-alpha.7+build.001", "1.4.3"] },
    [
      {},
      { bun: [], node: [] },
      { bun: ["1.4.3", "1.4.3"] },
      { bun: ["01.4.3"] },
      { bun: ["1.4.3-01"] },
      { bun: ["v1.4.3"] },
      { bun: ["1.*"] },
    ],
  ],
] as const;

// Kills: loosening class kind/flavour/network/TTL policy, dropping strict keys or numeric bounds, or accepting loose toolchain versions.
test.each(cases)("%s accepts only the documented shape", (name, valid, invalid) => {
  const schema = contract[name];
  const parsed: unknown = schema.safeParse(valid);
  expect(parsed).toEqual({ success: true, data: valid });
  for (const value of invalid) {
    expect(schema.safeParse(value).success).toBe(false);
  }
});

// Kills: offering a class with a disk or inode budget on a flavour whose backend cannot enforce
// one, or refusing the budget on a class served only by Linux flavours.
test("disk and inode budgets require classes served only by Linux flavours", () => {
  const budget = { ...limits, diskGiB: 0.001, inodes: 10 };
  expect(contract.SandboxClassSchema.safeParse({ ...checkClass, limits: budget }).success).toBe(
    false,
  );
  const linuxOnly = {
    ...checkClass,
    id: "check-linux",
    flavours: ["linux-container"],
    limits: budget,
  };
  const parsed: unknown = contract.SandboxClassSchema.safeParse(linuxOnly);
  expect(parsed).toEqual({ success: true, data: linuxOnly });
  expect(contract.SandboxClassSchema.safeParse(checkClass).success).toBe(true);
});

// Kills: allowing registry preparation for kinds whose catalogue policy requires prepare network none.
test("only check and build classes may opt into registry preparation", () => {
  for (const kind of ["check", "build"]) {
    expect(
      contract.SandboxClassSchema.safeParse({
        ...checkClass,
        kind,
        id: `${kind}-class`,
        maxTtlS: kind === "check" ? 900 : 1800,
        network: { ...network, prepare: "registry" },
      }).success,
    ).toBe(true);
  }
  for (const value of [
    {
      ...checkClass,
      kind: "terminal",
      id: "terminal-class",
      flavours: ["linux-guest"],
      maxTtlS: 120,
      network,
    },
    {
      ...checkClass,
      kind: "scratch",
      id: "scratch-class",
      flavours: ["linux-container"],
      maxTtlS: 7200,
      idleTtlS: 1800,
      network,
    },
  ]) {
    expect(
      contract.SandboxClassSchema.safeParse({
        ...value,
        network: { ...network, prepare: "registry" },
      }).success,
    ).toBe(false);
  }
});

const enumCases = [
  [
    "SandboxKindSchema",
    ["check", "build", "terminal", "agent", "eval", "service", "scratch", "macos-ui"],
  ],
  ["FlavourSchema", ["linux-container", "darwin-native", "linux-guest", "darwin-vm"]],
] as const;

// Kills: dropping any sandbox kind or flavour, including kinds reserved from v1 offers.
test.each(enumCases)("%s accepts every documented enum value", (name, values) => {
  for (const value of values) {
    expect(contract[name].safeParse(value)).toEqual({ success: true, data: value });
  }
});

// Kills: dropping any runtime or preparation network enum value.
test("network policy enums accept every documented value", () => {
  for (const runtime of ["none", "brokered", "lease-private", "open"]) {
    for (const prepare of ["none", "registry"]) {
      const value = { runtime, prepare };
      const parsed: unknown = contract.NetworkPolicySchema.safeParse(value);
      expect(parsed).toEqual({ success: true, data: value });
    }
  }
});

// Kills: keeping the Bun versions of a node in an engine Set, or accepting one that is repeated.
test("distinct Bun versions are found without an engine table", () => {
  const bun = ["1.0.0-first", "1.0.0-second", "1.0.0+first"];
  const add = spyOn(Set.prototype, "add");
  let distinct: boolean;
  let repeated: boolean;
  let added: unknown[];
  try {
    new Set<string>().add("control");
    distinct = contract.ToolchainsSchema.safeParse({ bun }).success;
    repeated = contract.ToolchainsSchema.safeParse({ bun: [...bun, "1.0.0-first"] }).success;
    added = add.mock.calls.map(([value]): unknown => value);
  } finally {
    add.mockRestore();
  }
  expect({ distinct, repeated }).toEqual({ distinct: true, repeated: false });
  expect(added).toContain("control");
  expect(added.filter((value) => bun.some((version) => version === value))).toEqual([]);
});
