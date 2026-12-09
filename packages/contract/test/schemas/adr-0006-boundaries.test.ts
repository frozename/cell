import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { encodeToken, execClaims, execToken } from "./exec-token-fixture.js";

const lease = { ok: true, expiresAt: 1200, execToken };
const command = {
  execId: "RUN_-1",
  argv: ["bun", "test"],
  cwd: ".",
  env: { MODE: "test" },
  timeoutS: 60,
  outputMaxBytes: 256,
};
const event = {
  id: "cursor_1",
  at: 100,
  client: "client",
  node: "node",
  type: "oom",
  leaseId: "lease",
};

// Kills: retaining token-expiry equality instead of the issuance-based cap.
test("renew accepts a 900-second token even when the lease lives longer", () => {
  expect(contract.RenewResponseSchema.safeParse(lease).success).toBe(true);
  for (const expiresAt of [999, 1000, 1200]) {
    const token = encodeToken(
      JSON.stringify({ ...execClaims, iat: 100, exp: Math.min(1000, expiresAt) }),
    );
    expect(
      contract.RenewResponseSchema.safeParse({ ...lease, expiresAt, execToken: token }).success,
    ).toBe(true);
  }
});

// Kills: allowing unknown or duplicate claims, including a duplicate whose name is escaped.
test("exec tokens reject ambiguous claim objects", () => {
  const json = JSON.stringify({ ...execClaims, iat: 100 });
  expect(contract.ExecTokenSchema.safeParse(encodeToken(json)).success).toBe(true);
  for (const member of ['"node":"node-a"', '"\\u006eode":"node-a"', '"extra":true']) {
    const token = encodeToken(`{${member},${json.slice(1)}`);
    expect(contract.ExecTokenSchema.safeParse(token).success).toBe(false);
  }
});

// Kills: treating a quoted key-like fragment inside a claim value as a JSON member.
test("exec claims allow escaped key-like text in string values", () => {
  const token = encodeToken(JSON.stringify({ ...execClaims, node: 'node "fake":value' }));
  expect(contract.ExecTokenSchema.safeParse(token).success).toBe(true);
});

// Kills: accepting nested claim objects where duplicate-key checking assumes flat claims.
test("exec claims reject nested objects", () => {
  for (const claims of [
    { ...execClaims, node: { value: "node" } },
    { ...execClaims, extra: {} },
  ]) {
    expect(contract.ExecTokenSchema.safeParse(encodeToken(JSON.stringify(claims))).success).toBe(
      false,
    );
  }
});

// Kills: allowing missing issuance time, a nonpositive lifetime or more than 900 signed seconds.
test("exec claims require a positive bounded lifetime", () => {
  for (const [iat, exp, valid] of [
    [100, 1000, true],
    [999, 1000, true],
    [undefined, 1000, false],
    [100, 1001, false],
    [1000, 1000, false],
    [1001, 1000, false],
  ] as const) {
    expect(contract.SandboxExecClaimsV1Schema.safeParse({ ...execClaims, iat, exp }).success).toBe(
      valid,
    );
  }
});

// Kills: applying the restricted execution grammar to all IDs or dropping the ASCII and length bounds.
test("general IDs differ from execution IDs and event cursors", () => {
  expect(contract.LeaseIdSchema.safeParse("Lease ID, with symbols: ~").success).toBe(true);
  for (const id of ["x".repeat(128), "X_-"]) {
    expect(contract.ExecArgsSchema.safeParse({ ...command, execId: id }).success).toBe(true);
    expect(contract.SandboxEventSchema.safeParse({ ...event, id }).success).toBe(true);
    expect(contract.EventsRequestSchema.safeParse({ lastEventId: id }).success).toBe(true);
  }
  for (const id of ["x".repeat(129), "with space", "x\n", "é", "a@@b"]) {
    expect(contract.ExecArgsSchema.safeParse({ ...command, execId: id }).success).toBe(false);
    expect(
      contract.SignalRequestSchema.safeParse({
        verb: "signal",
        execToken,
        args: { execId: id, sig: "SIGTERM" },
      }).success,
    ).toBe(false);
    expect(contract.SandboxEventSchema.safeParse({ ...event, id }).success).toBe(false);
    expect(contract.EventsRequestSchema.safeParse({ lastEventId: id }).success).toBe(false);
    if (id !== "with space") expect(contract.LeaseIdSchema.safeParse(id).success).toBe(false);
  }
});

// Kills: omitting credential-content checks from any command field, or scanning encoded stdin.
test("exec validates each command input independently", () => {
  const hit = "ghs_" + "a".repeat(20);
  for (const args of [
    { ...command, argv: ["bun", hit], stdin: null },
    { ...command, cwd: `src/${hit}`, stdin: null },
    { ...command, env: { MODE: hit }, stdin: null },
    { ...command, stdin: btoa(`\xFF${hit}\0`) },
  ]) {
    expect(contract.ExecRequestSchema.safeParse({ verb: "exec", execToken, args }).success).toBe(
      false,
    );
  }
  expect(
    contract.ExecArgsSchema.safeParse({ ...command, argv: ["bun", `task-${hit}`] }).success,
  ).toBe(true);
});
