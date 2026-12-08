import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { encodeToken, execClaims, execToken, mac, tokenFromBytes } from "./exec-token-fixture.js";

const client = {
  v: 1,
  aud: "cell:sandbox-control",
  iss: "issuer",
  node: "node-a",
  client: "client-a",
  verbs: ["sandbox.offer", "sandbox.renew"],
  iat: 100,
  exp: 1000,
};
const exec = execClaims;

// Kills: dropping a client procedure or widening the enum to operator, wildcard or non-sandbox verbs.
test("sandbox control grants only name the client procedures", () => {
  for (const verb of [
    "sandbox.offer",
    "sandbox.acquire",
    "sandbox.renew",
    "sandbox.release",
    "sandbox.list",
    "sandbox.events",
  ]) {
    expect(contract.SandboxClientProcedureSchema.safeParse(verb).success).toBe(true);
  }
  for (const invalid of [
    undefined,
    { verb: "sandbox.renew" },
    "sandbox.drain",
    "sandbox.extend",
    "sandbox.*",
  ]) {
    expect(contract.SandboxClientProcedureSchema.safeParse(invalid).success).toBe(false);
  }
});

// Kills: relaxing control-claim version, node and audience binding, unique client grants, or the signed TTL bound.
test("control claims are strict and bounded by a 900-second lifetime", () => {
  const schema = contract.SandboxClientClaimsV1Schema;
  const parsed: unknown = schema.safeParse(client);
  expect(parsed).toEqual({ success: true, data: client });
  for (const invalid of [
    { ...client, node: undefined },
    { ...client, operator: false },
    { ...client, aud: "cell:sandbox-exec" },
    { ...client, v: 2 },
    { ...client, verbs: [] },
    { ...client, verbs: ["sandbox.offer", "sandbox.offer"] },
    { ...client, verbs: ["sandbox.drain"] },
    { ...client, exp: client.iat },
    { ...client, exp: client.exp + 1 },
    { ...client, iat: 100.5 },
    { ...client, node: "" },
    { ...client, client: "" },
  ]) {
    expect(schema.safeParse(invalid).success).toBe(false);
  }
});

// Kills: accepting an empty lease ID or cross-plane claims, or widening exec grants.
test("exec claims bind v1 data-plane grants to a single opaque lease ID", () => {
  const schema = contract.SandboxExecClaimsV1Schema;
  const parsed: unknown = schema.safeParse(exec);
  expect(parsed).toEqual({ success: true, data: exec });
  for (const invalid of [
    { ...exec, workspaceKey: undefined },
    { ...exec, aud: "cell:sandbox-control" },
    { ...exec, v: 2 },
    { ...exec, kind: "test" },
    { ...exec, leaseId: "" },
    { ...exec, verbs: [] },
    { ...exec, verbs: ["*"] },
    { ...exec, verbs: ["hello", "hello"] },
    { ...exec, verbs: ["hello", "exec", "run"] },
    { ...exec, verbs: ["hello", "version", "run"] },
    { ...exec, exp: Infinity },
  ]) {
    expect(schema.safeParse(invalid).success).toBe(false);
  }
});

// Kills: loosening any of these exec claim identifiers to z.string().
test.each(["node", "client", "class", "workspaceKey"])(
  "exec claims reject an empty %s",
  (field) => {
    expect(contract.SandboxExecClaimsV1Schema.safeParse({ ...exec, [field]: "" }).success).toBe(
      false,
    );
  },
);

// Kills: normalizing lease ID case or accepting the empty string.
test("lease IDs preserve their nonempty opaque string values", () => {
  for (const value of ["Lease-A", "lease-a"]) {
    expect(contract.LeaseIdSchema.safeParse(value)).toEqual({ success: true, data: value });
  }
  expect(contract.LeaseIdSchema.safeParse("").success).toBe(false);
  expect(contract.LeaseIdSchema.safeParse(42).success).toBe(false);
});

// Kills: checking only the token envelope, using lossy UTF-8 decoding, or ignoring required claims.
test("exec tokens require a UTF-8 JSON object with valid v1 claims", () => {
  const schema = contract.ExecTokenSchema;
  expect(schema.safeParse(execToken)).toEqual({ success: true, data: execToken });
  const invalidUtf8 = JSON.stringify({
    ...exec,
    client: "Client",
    leaseId: "Lease",
    node: "INVALID",
  }).replace("INVALID", "\xFF");
  for (const token of [
    tokenFromBytes(invalidUtf8),
    encodeToken("{"),
    encodeToken("[]"),
    encodeToken("null"),
    encodeToken("{}"),
    ...Object.keys(exec).map((key) => encodeToken(JSON.stringify({ ...exec, [key]: undefined }))),
    encodeToken(JSON.stringify({ ...exec, exp: "1000" })),
    encodeToken(JSON.stringify({ ...exec, v: 2 })),
  ]) {
    expect(schema.safeParse(token).success).toBe(false);
  }
});

// Kills: accepting grants for a reserved kind, including with only universally eligible verbs.
test("v1 exec claims reject reserved kinds", () => {
  for (const kind of ["agent", "eval", "service", "macos-ui"]) {
    expect(contract.SandboxExecClaimsV1Schema.safeParse({ ...exec, kind }).success).toBe(false);
  }
});

const commonVerbs = ["hello", "version", "probe", "exec", "run", "signal", "prepare"];
const eligibleByKind = [
  ["check", ["sync-plan", "sync-apply"], ["git-in", "sync-out"]],
  ["build", ["sync-plan", "sync-apply"], ["git-in", "sync-out"]],
  ["terminal", ["git-in", "sync-out"], ["sync-plan", "sync-apply"]],
  ["scratch", ["git-in", "sync-out"], ["sync-plan", "sync-apply"]],
] as const;

// Kills: weakening kind verb eligibility, removing an eligible verb, or treating maintenance as a kind policy.
test.each(eligibleByKind)(
  "%s exec claims grant only kind-eligible verbs and optional gc",
  (kind, eligible, ineligible) => {
    const schema = contract.SandboxExecClaimsV1Schema;
    for (const extra of [[], ["gc"]]) {
      const value = { ...exec, kind, verbs: [...commonVerbs, ...eligible, ...extra] };
      expect(schema.safeParse(value).success).toBe(true);
    }
    for (const verb of [...ineligible, "fs", "attach"]) {
      const value = { ...exec, kind, verbs: [...commonVerbs, verb] };
      expect(schema.safeParse(value).success).toBe(false);
    }
  },
);

// Kills: accepting an exec-token payload with nonzero unused base64url bits.
test("the exec-token payload must round-trip to canonical base64url", () => {
  const json = JSON.stringify(exec);
  const remainder = new TextEncoder().encode(json).length % 3;
  const canonical = encodeToken(json + " ".repeat(4 - remainder));
  expect(canonical.endsWith(`A.${mac}`)).toBe(true);
  expect(contract.ExecTokenSchema.safeParse(canonical).success).toBe(true);
  expect(contract.ExecTokenSchema.safeParse(canonical.replace("A.", "B.")).success).toBe(false);
});

// Kills: accepting padded segments, malformed MACs, or a segment count other than two.
test("exec tokens keep the unpadded base64url framing and 32-byte MAC format", () => {
  for (const token of [
    execToken.replace(".", "=."),
    execToken.slice(0, -1),
    execToken.slice(0, -1) + "B",
    execToken + "=",
    execToken + ".extra",
    execToken.slice(0, -(mac.length + 1)),
  ]) {
    expect(contract.ExecTokenSchema.safeParse(token).success).toBe(false);
  }
});
