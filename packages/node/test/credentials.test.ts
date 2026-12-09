import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  decodeControlClaims,
  isCredentialValue,
  loadExecTokenSecret,
  mintExecToken,
  redactCredentials,
  verifyControlCredential,
  verifyExecToken,
} from "../src/credentials.js";

const secret = new Uint8Array(32).fill(7);
const lease = {
  id: "lease-a",
  client: "client-a",
  node: "node-a",
  kind: "check",
  classId: "class-a",
  workspaceKey: "workspace-a",
  expiresAt: 1200,
} as const;
const grants = ["hello", "version", "probe"] as const;

function issue(
  overrides: Readonly<Record<string, unknown>> = {},
  leaseExpiresAt: number = lease.expiresAt,
): string {
  return mintExecToken({
    key: secret,
    leaseExpiresAt,
    claims: {
      v: 1,
      aud: "cell:sandbox-exec",
      node: lease.node,
      leaseId: lease.id,
      client: lease.client,
      kind: lease.kind,
      class: lease.classId,
      workspaceKey: lease.workspaceKey,
      verbs: [...grants],
      iat: 1000,
      exp: 1200,
      ...overrides,
    },
  });
}

function signRaw(claims: Readonly<Record<string, unknown>>): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const tag = createHmac("sha256", secret).update(payload, "ascii").digest("base64url");
  return `${payload}.${tag}`;
}

// Kills: accepting a token after its tag or authenticated claims are changed.
test("exec verification authenticates canonical bytes before claims", () => {
  const valid = issue();
  const [payload, tag] = valid.split(".");
  if (payload === undefined || tag === undefined) throw new Error("Invalid issued token");
  expect(verifyExecToken({ token: valid, key: secret, lease, verb: "probe", now: 1000 }).ok).toBe(
    true,
  );
  expect(
    verifyExecToken({
      token: `${payload}.${tag.slice(0, -1)}A`,
      key: secret,
      lease,
      verb: "probe",
      now: 1000,
    }),
  ).toEqual({ ok: false, error: "lease_invalid" });
  const altered = btoa(JSON.stringify({ v: 1, aud: "cell:sandbox-exec", node: "node-b" }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  expect(
    verifyExecToken({ token: `${altered}.${tag}`, key: secret, lease, verb: "probe", now: 1000 }),
  ).toEqual({ ok: false, error: "lease_invalid" });
});

// Kills: accepting expired, over-cap, future-issued, or lease-mismatched tokens.
test("exec verification enforces expiry, skew, lease and grant binding", () => {
  expect(verifyExecToken({ token: issue(), key: secret, lease, verb: "probe", now: 1200 }).ok).toBe(
    false,
  );
  expect(
    verifyExecToken({
      token: signRaw({
        v: 1,
        aud: "cell:sandbox-exec",
        node: lease.node,
        leaseId: lease.id,
        client: lease.client,
        kind: lease.kind,
        class: lease.classId,
        workspaceKey: lease.workspaceKey,
        verbs: [...grants],
        iat: 1000,
        exp: 1201,
      }),
      key: secret,
      lease,
      verb: "probe",
      now: 1000,
    }).ok,
  ).toBe(false);
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      lease: { ...lease, id: "lease-b" },
      verb: "probe",
      now: 1000,
    }).ok,
  ).toBe(false);
  expect(verifyExecToken({ token: issue(), key: secret, lease, verb: "exec", now: 1000 })).toEqual({
    ok: false,
    error: "reject",
  });
  expect(
    verifyExecToken({ token: issue(), key: secret, lease: undefined, verb: "probe", now: 1000 }),
  ).toEqual({ ok: false, error: "lease_invalid" });
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      lease: { ...lease, kind: "build" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual({ ok: false, error: "lease_invalid" });
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      lease: { ...lease, id: "lease-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual({ ok: false, error: "lease_invalid" });
  expect(
    verifyExecToken({ token: issue({ iat: 1030 }), key: secret, lease, verb: "probe", now: 1000 })
      .ok,
  ).toBe(false);
  expect(
    verifyExecToken({
      token: issue({ iat: 1031, exp: 1200 }),
      key: secret,
      lease,
      verb: "probe",
      now: 1000,
    }).ok,
  ).toBe(false);
});

// Kills: removing the node claim's binding to the lease.
test("exec verification rejects a different lease node", () => {
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      lease: { ...lease, node: "node-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual({ ok: false, error: "lease_invalid" });
});

// Kills: removing the client claim's binding to the lease.
test("exec verification rejects a different lease client", () => {
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      lease: { ...lease, client: "client-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual({ ok: false, error: "lease_invalid" });
});

// Kills: removing the class claim's binding to the lease.
test("exec verification rejects a different lease class", () => {
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      lease: { ...lease, classId: "class-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual({ ok: false, error: "lease_invalid" });
});

// Kills: removing the workspaceKey claim's binding to the lease.
test("exec verification rejects a different lease workspace key", () => {
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      lease: { ...lease, workspaceKey: "workspace-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual({ ok: false, error: "lease_invalid" });
});

// Kills: accepting an expired token while its longer-lived lease remains valid.
test("exec verification enforces the token expiry before the lease expires", () => {
  const longLease = { ...lease, expiresAt: 2000 };
  const token = issue({ exp: 1900 }, longLease.expiresAt);
  expect(
    verifyExecToken({ token, key: secret, lease: longLease, verb: "probe", now: 1899 }).ok,
  ).toBe(true);
  for (const now of [1900, 1901]) {
    expect(verifyExecToken({ token, key: secret, lease: longLease, verb: "probe", now })).toEqual({
      ok: false,
      error: "lease_invalid",
    });
  }
});

// Kills: accepting duplicate or unknown control members before signature verification.
test("control claims decode strictly before credential verification", async () => {
  const credential = "untrusted header claims HS256";
  let calls = 0;
  const verifier = {
    verify: (): Promise<boolean> => {
      calls += 1;
      return Promise.resolve(true);
    },
  };
  const claims = JSON.stringify({
    v: 1,
    iss: "issuer-a",
    aud: "cell:sandbox-control",
    node: "node-a",
    client: "client-a",
    verbs: ["sandbox.offer"],
    iat: 1000,
    exp: 1100,
  });
  expect(decodeControlClaims(claims)).toMatchObject({ iss: "issuer-a" });
  expect(decodeControlClaims(claims.replace('"v":1', '"v":1,"v":1'))).toBeUndefined();
  expect(decodeControlClaims(claims.replace('"v":1', '"v":1,"\\u0076":1'))).toBeUndefined();
  expect(decodeControlClaims(claims.replace('"v":1', '"v":2'))).toBeUndefined();
  expect(decodeControlClaims(claims.replace('"v":1', '"extra":0,"v":1'))).toBeUndefined();
  const keyConfig = { issuer: "issuer-a", keyId: "key-a", algorithm: "EdDSA" } as const;
  const keys = [keyConfig];
  let selectedAlgorithm = "";
  const configuredVerifier = {
    verify: (input: { readonly algorithm: string }): Promise<boolean> => {
      calls += 1;
      selectedAlgorithm = input.algorithm;
      return Promise.resolve(true);
    },
  };
  expect(
    await verifyControlCredential({
      credential,
      claimsJson: claims,
      keyId: "key-a",
      now: 1000,
      keys,
      verifier: configuredVerifier,
    }),
  ).toMatchObject({ ok: true });
  expect(selectedAlgorithm).toBe("EdDSA");
  expect(
    await verifyControlCredential({
      credential,
      claimsJson: claims,
      keyId: "key-a",
      now: 1000,
      keys: [{ ...keyConfig, algorithm: "RS256" }],
      verifier: { verify: (): Promise<boolean> => Promise.resolve(false) },
    }),
  ).toEqual({ ok: false, error: "Unauthorized" });
  expect(
    await verifyControlCredential({
      credential,
      claimsJson: claims,
      keyId: "wrong",
      now: 1000,
      keys,
      verifier,
    }),
  ).toEqual({ ok: false, error: "Unauthorized" });
  expect(
    await verifyControlCredential({
      credential,
      claimsJson: claims.replace("issuer-a", "issuer-b"),
      keyId: "key-a",
      now: 1000,
      keys,
      verifier,
    }),
  ).toEqual({ ok: false, error: "Unauthorized" });
  expect(calls).toBe(1);
});

// Kills: allowing control claims outside the 30-second issuance skew or expiry boundary.
test("control credential time window is strict", () => {
  const base = {
    v: 1,
    iss: "issuer-a",
    aud: "cell:sandbox-control",
    node: "node-a",
    client: "client-a",
    verbs: ["sandbox.offer"],
    exp: 1100,
  };
  expect(decodeControlClaims(JSON.stringify({ ...base, iat: 1030 }), 1000)).toBeDefined();
  expect(decodeControlClaims(JSON.stringify({ ...base, iat: 1031 }), 1000)).toBeUndefined();
  expect(
    decodeControlClaims(JSON.stringify({ ...base, iat: 1000, exp: 1000 }), 1000),
  ).toBeUndefined();
  expect(
    decodeControlClaims(JSON.stringify({ ...base, iat: 1000, exp: 1901 }), 1000),
  ).toBeUndefined();
});

// Kills: reading undersized or group/world-readable HMAC key files.
test("exec key files require 256 bits and private permissions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cell-node-key-"));
  const path = join(directory, "key");
  try {
    await writeFile(path, secret, { mode: 0o600 });
    expect(await loadExecTokenSecret(path)).toHaveLength(32);
    await writeFile(path, new Uint8Array(31), { mode: 0o600 });
    expect(loadExecTokenSecret(path)).rejects.toThrow();
    await writeFile(path, secret, { mode: 0o644 });
    await chmod(path, 0o644);
    expect(loadExecTokenSecret(path)).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Kills: leaking token-shaped credentials in logs, errors, or env screening.
test("credential helpers redact opaque tokens and recognize credentials", () => {
  const token = issue();
  const line = redactCredentials(`failed ${token} bearer ${token}`);
  const errorText = redactCredentials(new Error(token).message);
  expect(line).not.toContain(token);
  expect(errorText).not.toContain(token);
  expect(redactCredentials(`Authorization: Bearer ${token}`)).not.toContain(token);
  expect(redactCredentials(`error: "${token}"`)).not.toContain(token);
  expect(isCredentialValue(token)).toBe(true);
  expect(isCredentialValue("ordinary text")).toBe(false);
});
