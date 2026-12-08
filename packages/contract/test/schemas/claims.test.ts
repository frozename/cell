import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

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
const exec = {
  v: 1,
  aud: "cell:sandbox-exec",
  node: "node-a",
  leaseId: "af301bd423ae55f58adac1475819832f",
  client: "client-a",
  kind: "check",
  class: "check-m",
  workspaceKey: "workspace",
  verbs: ["hello", "version", "exec", "run"],
  exp: 1000,
};

// Kills: widening the v1 procedure grant enum to operator, wildcard or non-sandbox verbs.
test("sandbox control grants only name the client procedures", () => {
  for (const verb of [
    "sandbox.offer",
    "sandbox.acquire",
    "sandbox.renew",
    "sandbox.release",
    "sandbox.list",
    "sandbox.events",
  ]) {
    expect<string>(contract.SandboxClientProcedureSchema.parse(verb)).toBe(verb);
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
  const parsed: unknown = schema.parse(client);
  expect(parsed).toEqual(client);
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
    { ...client, node: "n".repeat(129) },
    { ...client, client: "someone@@else" },
  ]) {
    expect(schema.safeParse(invalid).success).toBe(false);
  }
});

// Kills: accepting cross-plane or unknown exec claims, short lease IDs or wildcard/duplicate exec grants.
test("exec claims bind strict v1 data-plane grants to a single lease", () => {
  const schema = contract.SandboxExecClaimsV1Schema;
  const parsed: unknown = schema.parse(exec);
  expect(parsed).toEqual(exec);
  for (const invalid of [
    { ...exec, workspaceKey: undefined },
    { ...exec, iat: 99 },
    { ...exec, generation: 1 },
    { ...exec, aud: "cell:sandbox-control" },
    { ...exec, v: 2 },
    { ...exec, kind: "test" },
    { ...exec, leaseId: exec.leaseId.slice(1) },
    { ...exec, leaseId: "z".repeat(32) },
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
