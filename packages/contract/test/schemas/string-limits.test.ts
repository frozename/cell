import * as contract from "@cell/contract";
import { JsonEntries, KeyedMap } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

import { execToken } from "./exec-token-fixture.js";

type Schema = {
  safeParse(value: unknown): { error?: { issues: { code: string; path: PropertyKey[] }[] } };
};

const lineBytes = 16_777_216;
const pathBytes = 4095;

const acquire = {
  client: "client",
  kind: "check",
  class: "small",
  tag: "tag",
  ttlS: 1,
  priority: 0,
  preemptible: true,
  requirements: {},
  waitMs: 0,
};
const granted = {
  ok: true,
  leaseId: "lease",
  node: "node",
  expiresAt: 1,
  kind: "check",
  class: "small",
  flavour: "linux-container",
  workspaceKey: "workspace",
  limits: { memGiB: 1, cpuPct: 1, pids: 1, timeoutS: 1, outputMaxBytes: 1 },
  execToken: "token",
  ssh: { host: "host", port: 22, user: "user", hostKeyFingerprint: `SHA256:${"A".repeat(43)}` },
};
const hello = {
  protocol: 3,
  contract: "v1",
  flavour: "linux-container",
  toolchains: { bun: [] },
  root: "/workspace",
  verbs: [],
};
const command = { execId: "run", argv: ["x"], cwd: ".", env: {}, timeoutS: 1, outputMaxBytes: 1 };

function request(verb: string, args: unknown, token = execToken): unknown {
  return { verb, execToken: token, args };
}

// Each value breaks its field's own rule too, so a rule that ran would add its own issue.
const fields: readonly [string, Schema, number, string, (value: string) => unknown][] = [
  ["identifier", contract.LeaseIdSchema, 128, "@", (value): unknown => value],
  ["tag", contract.AcquireRequestSchema, 256, "@", (tag): unknown => ({ ...acquire, tag })],
  [
    "repository key",
    contract.AcquireRequestSchema,
    128,
    "@",
    (repoKey): unknown => ({ ...acquire, requirements: { repoKey } }),
  ],
  [
    "acquire Bun version",
    contract.AcquireRequestSchema,
    256,
    "+",
    (bun): unknown => ({ ...acquire, requirements: { bun } }),
  ],
  [
    "probe Bun version",
    contract.ProbeRequestSchema,
    256,
    "+",
    (bun): unknown => request("probe", { bun }),
  ],
  [
    "prepare Bun version",
    contract.PrepareRequestSchema,
    256,
    ".",
    (bun): unknown => request("prepare", { lockfileDigest: "a".repeat(64), bun, gitContext: null }),
  ],
  [
    "toolchain Bun version",
    contract.ToolchainsSchema,
    256,
    "+",
    (bun): unknown => ({ bun: [bun] }),
  ],
  [
    "SSH host",
    contract.AcquireResponseSchema,
    253,
    ".",
    (host): unknown => ({ ...granted, ssh: { ...granted.ssh, host } }),
  ],
  [
    "acquire token",
    contract.AcquireResponseSchema,
    contract.maxExecTokenLength,
    ".",
    (value): unknown => ({ ...granted, execToken: value }),
  ],
  [
    "renew token",
    contract.RenewResponseSchema,
    contract.maxExecTokenLength,
    ".",
    (value): unknown => ({ ok: true, expiresAt: 1, execToken: value }),
  ],
  [
    "inline data",
    contract.FsRequestSchema,
    1_398_104,
    "!",
    (data): unknown => request("fs", { op: "write", path: "a", data }),
  ],
  [
    "environment value",
    contract.ExecArgsSchema,
    lineBytes,
    "\0",
    (value): unknown => ({ ...command, env: { NAME: value } }),
  ],
  [
    "observed path",
    contract.WriteBackRefusalSchema,
    lineBytes,
    "/",
    (path): unknown => ({ path, reason: "denied-path" }),
  ],
];

function issues(schema: Schema, value: unknown): string[] {
  return (schema.safeParse(value).error?.issues ?? []).map(({ code }) => code);
}

// Kills: dropping a maximum length, moving it by one, or running a field's own rule on a longer value.
test.each(fields)("the length of a %s is checked first", (_name, schema, max, unit, place) => {
  expect(issues(schema, place(unit.repeat(max + 1)))).toEqual(["too_big"]);
  const longest = issues(schema, place(unit.repeat(max)));
  expect(longest.length).toBeGreaterThan(0);
  expect(longest).not.toContain("too_big");
});

// Kills: leaving a glob pattern unbounded, moving its limit by one, or running its own rule on a longer value.
test("a glob pattern is limited to 4095 bytes of UTF-8", () => {
  const glob = (pattern: string): string[] =>
    issues(contract.FsRequestSchema, request("fs", { op: "glob", path: ".", pattern }));
  expect(glob("*".repeat(pathBytes + 1))).toEqual(["custom"]);
  expect(glob("é".repeat(2047))).toEqual([]);
  expect(glob("é".repeat(2048))).toEqual(["custom"]);
});

// Kills: leaving a wire argument unbounded, or refusing the longest one a line could carry.
test("a wire argument is limited by the length of a line", () => {
  const accepts = (length: number): boolean =>
    contract.parseExecWireArgs({
      ...command,
      env: new JsonEntries(new KeyedMap()),
      stdin: null,
      argv: ["a".repeat(length)],
    }) !== undefined;
  expect(accepts(lineBytes)).toBe(true);
  expect(accepts(lineBytes + 1)).toBe(false);
});

// Kills: leaving the sandbox root unbounded, moving its limit by one, or counting characters instead of bytes.
test("a sandbox root is limited to 4095 bytes of UTF-8", () => {
  const accepts = (root: string): boolean =>
    contract.HelloResponseSchema.safeParse({ ...hello, root }).success;
  expect(accepts(`/${"a".repeat(pathBytes - 1)}`)).toBe(true);
  expect(accepts(`/${"a".repeat(pathBytes)}`)).toBe(false);
  expect(accepts(`/${"é".repeat(2047)}`)).toBe(true);
  expect(accepts(`/${"é".repeat(2048)}`)).toBe(false);
});

// Kills: a version limit that refuses a valid version of the longest length.
test("a valid Bun version may hold 256 characters", () => {
  const version = (length: number): string => "1.4.3+".padEnd(length, "a");
  const accepts = (bun: string): boolean =>
    contract.ToolchainsSchema.safeParse({ bun: [bun] }).success;
  expect(accepts(version(256))).toBe(true);
  expect(accepts(version(257))).toBe(false);
});

// Kills: giving an export request a token field other than the bounded exec token, or leaving a
// layout link without a maximum length.
test("export strings have a maximum length", () => {
  expect(contract.ExportPlanRequestSchema.shape.execToken).toBe(contract.ExecTokenSchema);
  expect(contract.ExportReadRequestSchema.shape.execToken).toBe(contract.ExecTokenSchema);
  const over = "x".repeat(contract.maxExecTokenLength + 1);
  expect(contract.ExportPlanRequestSchema.safeParse(request("export-plan", {}, over)).success).toBe(
    false,
  );
  const scenario = (link: string): boolean =>
    contract.ExportScenarioSchema.safeParse({
      name: "symlink-escape",
      verb: "export-plan",
      refusal: { condition: "symlink-escape", code: "reject" },
      declaration: { paths: [".cell-export/a"] },
      layout: [{ path: ".cell-export/a", type: "symlink", link }],
    }).success;
  expect(scenario("/".repeat(pathBytes))).toBe(true);
  expect(scenario("/".repeat(pathBytes + 1))).toBe(false);
});
