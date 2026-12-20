import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { encodeToken, execClaims, execToken, mac } from "./exec-token-fixture.js";

const verbs = [
  "hello",
  "version",
  "probe",
  "exec",
  "run",
  "signal",
  "prepare",
  "sync-plan",
  "sync-apply",
  "gc",
];

function padded(bytes: number): string {
  const json = JSON.stringify(execClaims);
  return encodeToken(json + " ".repeat(bytes - json.length));
}

// Kills: setting the token length bound below what the largest schema-valid minted claims encode to.
test("the widest minted claims still fit the exec token bound", () => {
  const widest = {
    ...execClaims,
    node: '"'.repeat(128),
    leaseId: "\\".repeat(128),
    client: '"'.repeat(128),
    class: "\\".repeat(128),
    workspaceKey: '"'.repeat(128),
    verbs,
    iat: Number.MAX_SAFE_INTEGER - 900,
    exp: Number.MAX_SAFE_INTEGER,
  };
  expect(contract.SandboxExecClaimsV1Schema.safeParse(widest).success).toBe(true);
  const token = encodeToken(JSON.stringify(widest));
  expect(token.length).toBeLessThanOrEqual(contract.maxExecTokenLength);
  expect(contract.ExecTokenSchema.safeParse(token).success).toBe(true);
  expect(
    contract.RequestHeaderSchema.safeParse({ verb: "hello", execToken: token, args: {} }),
  ).toHaveProperty("success", true);
});

// Kills: dropping the length bound from the exec token schema.
test("the exec token schema refuses a well-formed token over the bound", () => {
  const fits = padded(3000);
  const over = padded(Math.ceil((contract.maxExecTokenLength * 3) / 4));
  expect(fits.length).toBeLessThanOrEqual(contract.maxExecTokenLength);
  expect(over.length).toBeGreaterThan(contract.maxExecTokenLength);
  expect(contract.ExecTokenSchema.safeParse(execToken).success).toBe(true);
  expect(contract.ExecTokenSchema.safeParse(fits).success).toBe(true);
  expect(contract.ExecTokenSchema.safeParse(over).success).toBe(false);
});

// Kills: leaving the request header's token field unbounded, which lets arbitrary-length text reach the MAC.
test("the request header refuses a token over the bound without parsing it", () => {
  const header = (execToken: string): unknown => ({ verb: "hello", execToken, args: {} });
  const bound = contract.maxExecTokenLength;
  expect(contract.RequestHeaderSchema.safeParse(header("x".repeat(bound))).success).toBe(true);
  expect(contract.RequestHeaderSchema.safeParse(header("x".repeat(bound + 1))).success).toBe(false);
});

const commonVerbs = ["hello", "version", "probe", "exec", "run", "signal", "prepare", "gc"];
const grantsByOfferedKind = [
  ["check", [...commonVerbs, "sync-plan", "sync-apply"]],
  ["build", [...commonVerbs, "sync-plan", "sync-apply"]],
  ["terminal", [...commonVerbs, "git-in", "sync-out"]],
  ["scratch", [...commonVerbs, "git-in", "sync-out"]],
] as const;

// Kills: dropping a permitted verb from a kind's grant, or admitting a verb the kind is not eligible for, fs and attach included.
test("each offered kind accepts its full verb grant and refuses every other schema verb", () => {
  const schemaVerbs = contract.DataPlaneVerbSchema.options;
  const granted = new Set<string>();
  for (const [kind, verbs] of grantsByOfferedKind) {
    const claims = { ...execClaims, kind, verbs: [...verbs] };
    expect(contract.SandboxExecClaimsV1Schema.safeParse(claims).success).toBe(true);
    const token = encodeToken(JSON.stringify(claims));
    expect(token.length).toBeLessThanOrEqual(contract.maxExecTokenLength);
    expect(contract.ExecTokenSchema.safeParse(token).success).toBe(true);
    for (const verb of verbs) granted.add(verb);
    for (const verb of schemaVerbs.filter((candidate) => !verbs.includes(candidate))) {
      const widened = { ...claims, verbs: [...verbs, verb] };
      expect(contract.SandboxExecClaimsV1Schema.safeParse(widened).success).toBe(false);
    }
  }
  expect(schemaVerbs).toHaveLength(14);
  expect(granted.size).toBe(12);
  expect(schemaVerbs.filter((verb) => !granted.has(verb))).toEqual(["fs", "attach"]);
});

// Kills: an off-by-one in the token length bound, or measuring the bound on the decoded payload instead of the wire token.
test("a valid exec token of exactly the bound is accepted and the next encodable size is refused", () => {
  const payloadBytes = ((contract.maxExecTokenLength - mac.length - 1) * 3) / 4;
  const atBound = padded(payloadBytes);
  const beyond = padded(payloadBytes + 1);
  expect(atBound).toHaveLength(contract.maxExecTokenLength);
  expect(beyond.length).toBeGreaterThan(contract.maxExecTokenLength);
  expect(contract.ExecTokenSchema.safeParse(atBound).success).toBe(true);
  expect(contract.ExecTokenSchema.safeParse(beyond).success).toBe(false);
  expect(
    contract.RequestHeaderSchema.safeParse({ verb: "hello", execToken: atBound, args: {} }).success,
  ).toBe(true);
  expect(
    contract.RequestHeaderSchema.safeParse({ verb: "hello", execToken: beyond, args: {} }).success,
  ).toBe(false);
});
