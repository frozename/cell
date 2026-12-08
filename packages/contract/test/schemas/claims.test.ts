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
  const opaque = { ...client, node: "N".repeat(129), client: "Client@@é" };
  const parsed: unknown = schema.safeParse(opaque);
  expect(parsed).toEqual({ success: true, data: opaque });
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

// Kills: imposing a lease ID format, accepting an empty ID or cross-plane claims, or widening exec grants.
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

// Kills: restricting lease ID length or format, normalizing case, or accepting the empty string.
test("lease IDs preserve their nonempty opaque string values", () => {
  for (const value of ["A", "a", "Léase@@" + "X".repeat(129)]) {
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

// Kills: resolving unknown or duplicate exec claim keys by rejecting them in the shape check.
test("exec tokens check required claims without a strict claim-key policy", () => {
  for (const json of [
    JSON.stringify({ ...exec, extension: true }),
    `{"v":1,${JSON.stringify(exec).slice(1)}`,
  ]) {
    expect(contract.ExecTokenSchema.safeParse(encodeToken(json)).success).toBe(true);
  }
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
