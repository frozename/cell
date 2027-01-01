import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { encodeToken, execClaims, execToken } from "./exec-token-fixture.js";

const exportVerbs = ["export-plan", "export-read"] as const;
const outputs = { paths: [".cell-export/a.csv", ".cell-export/report.md"] };
const acquire = {
  client: "client-a",
  kind: "check",
  class: "check-m",
  tag: "project check",
  ttlS: 900,
  priority: 3,
  preemptible: true,
  requirements: {},
  waitMs: 0,
};
const hello = {
  protocol: 3,
  contract: "v1",
  flavour: "linux-container",
  toolchains: { bun: ["1.4.3"] },
  root: "/workspace",
  verbs: ["hello", "version", "exec", "run"],
};
const grants: readonly (readonly [contract.SandboxKind, readonly contract.DataPlaneVerb[]])[] = [
  ["check", ["hello", "version", "sync-plan"]],
  ["build", ["hello", "version", "sync-plan"]],
  ["terminal", ["hello", "version", "git-in"]],
  ["scratch", ["hello", "version", "git-in"]],
];

// Kills: keeping the signed claims closed to the export verbs for check, or opening them to a kind
// that is not export-eligible, which would let a build, terminal or scratch lease carry them.
test("exec claims carry the export verbs for check and for no other kind", () => {
  for (const [kind, verbs] of grants) {
    const claims = { ...execClaims, kind, verbs: [...verbs, ...exportVerbs] };
    expect(contract.SandboxExecClaimsV1Schema.safeParse(claims).success).toBe(kind === "check");
    expect(contract.SandboxExecClaimsV1Schema.safeParse({ ...claims, verbs }).success).toBe(true);
    for (const verb of exportVerbs) {
      expect(contract.hasKindClaimVerbs({ kind, verbs: [verb] })).toBe(kind === "check");
    }
  }
  expect(contract.hasKindClaimVerbs({ kind: "check", verbs: ["fs"] })).toBe(false);
  expect(contract.hasKindClaimVerbs({ kind: "check", verbs: ["sync-plan"] })).toBe(true);
  expect(contract.hasKindClaimVerbs({ kind: "agent", verbs: ["hello"] })).toBe(false);
});

// Kills: admitting one export verb without the other in a signed claim or an advertised verb list.
test("claims and hello name both export verbs or neither", () => {
  for (const verb of exportVerbs) {
    const claims = { ...execClaims, verbs: [...execClaims.verbs, verb] };
    expect(contract.SandboxExecClaimsV1Schema.safeParse(claims).success).toBe(false);
    expect(
      contract.HelloResponseSchema.safeParse({ ...hello, verbs: [...hello.verbs, verb] }),
    ).toHaveProperty("success", false);
  }
  const both = { ...hello, verbs: [...hello.verbs, ...exportVerbs] };
  expect(contract.HelloResponseSchema.safeParse(both).success).toBe(true);
  expect(contract.HelloResponseSchema.safeParse(hello).success).toBe(true);
});

// Kills: dropping the optional outputs declaration from acquire, requiring it of every acquire,
// or admitting it for a kind that can never carry the export grant.
test("acquire declares outputs optionally, and only for an export-eligible kind", () => {
  const schema = contract.AcquireRequestSchema;
  const parsed = schema.parse(acquire);
  expect(Object.keys(parsed)).not.toContain("outputs");
  expect(schema.parse({ ...acquire, outputs }).outputs).toEqual({
    ...outputs,
    maxBytes: contract.EXPORT_MAX_BYTES,
    maxFiles: contract.EXPORT_MAX_FILES,
  });
  expect(schema.safeParse({ ...acquire, kind: "build", outputs }).success).toBe(false);
  expect(schema.safeParse({ ...acquire, kind: "build" }).success).toBe(true);
  expect(schema.safeParse({ ...acquire, outputs: { paths: [] } }).success).toBe(false);
  expect(schema.safeParse({ ...acquire, outputs: { paths: ["src/a.csv"] } }).success).toBe(false);
  expect(schema.safeParse({ ...acquire, outputs: { ...outputs, maxFiles: 1025 } }).success).toBe(
    false,
  );
});

// Kills: leaving the export requests outside the data-plane request union, or letting the union
// take export-plan arguments.
test("the data-plane request union carries the export requests", () => {
  const plan = { verb: "export-plan", execToken, args: {} };
  const read = { verb: "export-read", execToken, args: { paths: outputs.paths } };
  expect(contract.DataPlaneRequestSchema.safeParse(plan).success).toBe(true);
  expect(contract.DataPlaneRequestSchema.safeParse(read).success).toBe(true);
  expect(
    contract.DataPlaneRequestSchema.safeParse({ ...plan, args: { paths: outputs.paths } }).success,
  ).toBe(false);
  expect(contract.DataPlaneRequestSchema.safeParse({ ...read, args: {} }).success).toBe(false);
});

// Kills: validating the export request token as unchecked text instead of signed v1 exec claims.
test("export requests refuse a malformed exec token", () => {
  const malformed = encodeToken(JSON.stringify({ ...execClaims, v: 2 }));
  for (const token of ["sample-token", malformed]) {
    const plan = { verb: "export-plan", execToken: token, args: {} };
    const read = { verb: "export-read", execToken: token, args: { paths: outputs.paths } };
    expect(contract.ExportPlanRequestSchema.safeParse(plan).success).toBe(false);
    expect(contract.ExportReadRequestSchema.safeParse(read).success).toBe(false);
  }
  expect(
    contract.ExportPlanRequestSchema.safeParse({ verb: "export-plan", execToken, args: {} })
      .success,
  ).toBe(true);
});
