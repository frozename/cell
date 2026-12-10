import type { SandboxClientClaimsV1 } from "@cell/contract";

import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type ControlCredentialVerifier,
  decodeControlClaims,
  type ExecLeaseBinding,
  isCredentialValue,
  loadExecTokenKey,
  mintExecToken,
  redactCredentials,
  verifyControlCredential,
  verifyExecToken,
} from "../src/credentials.js";
import { LeaseStore } from "../src/lease-store.js";
import { grant, limits } from "./fixtures.js";

const secret = randomBytes(32);
const grants = ["hello", "version", "probe"] as const;
const invalidLease = { ok: false, code: "lease_invalid", message: "Invalid lease" } as const;
const reject = { ok: false, code: "reject", message: "Verb not granted" } as const;
const unauthorized = { ok: false, code: "UNAUTHORIZED", message: "Unauthorized" } as const;
const lease = {
  authenticatedClient: "client-a",
  liveVerbs: grants,
  maintenanceGranted: false,
  state: "active",
  id: "lease-a",
  client: "client-a",
  node: "node-a",
  kind: "check",
  classId: "class-a",
  workspaceKey: "workspace-a",
  expiresAt: 1200,
} as const satisfies ExecLeaseBinding;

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

function signJson(json: string, key: Uint8Array = secret): string {
  const payload = Buffer.from(json).toString("base64url");
  const tag = createHmac("sha256", key).update(payload, "ascii").digest("base64url");
  return `${payload}.${tag}`;
}

// Kills: accepting a token after its tag or authenticated claims are changed.
test("exec verification authenticates canonical bytes before claims", () => {
  const valid = issue();
  const [payload, tag] = valid.split(".");
  if (payload === undefined || tag === undefined) throw new Error("Invalid issued token");
  expect(
    verifyExecToken({ token: valid, key: secret, leaseBinding: lease, verb: "probe", now: 1000 })
      .ok,
  ).toBe(true);
  const wrongTag = (tag.startsWith("A") ? "B" : "A") + tag.slice(1);
  expect(
    verifyExecToken({
      token: `${payload}.${wrongTag}`,
      key: secret,
      leaseBinding: lease,
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
  const altered = btoa(JSON.stringify({ v: 1, aud: "cell:sandbox-exec", node: "node-b" }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  expect(
    verifyExecToken({
      token: `${altered}.${tag}`,
      key: secret,
      leaseBinding: lease,
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
});

// Kills: accepting an expired token, ignoring a shortened lease's deadline, allowing future issuance, or dropping lease/grant binding.
test("exec verification enforces exclusive deadlines, issuance time, lease and grant binding", () => {
  expect(
    verifyExecToken({ token: issue(), key: secret, leaseBinding: lease, verb: "probe", now: 1200 })
      .ok,
  ).toBe(false);
  const oldToken = issue({ exp: 1201 }, 1201);
  expect(
    verifyExecToken({ token: oldToken, key: secret, leaseBinding: lease, verb: "probe", now: 1199 })
      .ok,
  ).toBe(true);
  expect(
    verifyExecToken({
      token: oldToken,
      key: secret,
      leaseBinding: lease,
      verb: "probe",
      now: 1200,
    }),
  ).toEqual(invalidLease);
  expect(
    verifyExecToken({ token: issue(), key: secret, leaseBinding: lease, verb: "exec", now: 1000 }),
  ).toEqual(reject);
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      leaseBinding: undefined,
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      leaseBinding: { ...lease, kind: "build" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      leaseBinding: { ...lease, id: "lease-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
  expect(
    verifyExecToken({
      token: issue({ iat: 1001 }),
      key: secret,
      leaseBinding: lease,
      verb: "probe",
      now: 1000,
    }).ok,
  ).toBe(false);
  expect(
    verifyExecToken({
      token: issue({ iat: 1030 }),
      key: secret,
      leaseBinding: lease,
      verb: "probe",
      now: 1000,
    }).ok,
  ).toBe(false);
  expect(
    verifyExecToken({
      token: issue({ iat: 1031, exp: 1200 }),
      key: secret,
      leaseBinding: lease,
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
      leaseBinding: { ...lease, node: "node-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
});

// Kills: removing the client claim's binding to the lease.
test("exec verification rejects a different lease client", () => {
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      leaseBinding: { ...lease, client: "client-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
});

// Kills: removing the class claim's binding to the lease.
test("exec verification rejects a different lease class", () => {
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      leaseBinding: { ...lease, classId: "class-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
});

// Kills: removing the workspaceKey claim's binding to the lease.
test("exec verification rejects a different lease workspace key", () => {
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      leaseBinding: { ...lease, workspaceKey: "workspace-b" },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
});

// Kills: accepting an expired token while its longer-lived lease remains valid.
test("exec verification enforces the token expiry before the lease expires", () => {
  const longLease = { ...lease, expiresAt: 2000 };
  const token = issue({ exp: 1900 }, longLease.expiresAt);
  expect(
    verifyExecToken({ token, key: secret, leaseBinding: longLease, verb: "probe", now: 1899 }).ok,
  ).toBe(true);
  for (const now of [1900, 1901]) {
    expect(
      verifyExecToken({ token, key: secret, leaseBinding: longLease, verb: "probe", now }),
    ).toEqual(invalidLease);
  }
});

const controlClaims: SandboxClientClaimsV1 = {
  v: 1,
  iss: "issuer-a",
  aud: "cell:sandbox-control",
  node: "node-a",
  client: "client-a",
  verbs: ["sandbox.offer"],
  iat: 1000,
  exp: 1100,
};
const controlJson = JSON.stringify(controlClaims);
const encoder = new TextEncoder();

const controlKey = {
  issuer: "issuer-a",
  keyId: "key-a",
  algorithm: "EdDSA",
  clients: ["client-a", "client-b"],
  nodes: ["node-a", "node-b"],
} as const;

const control = {
  credential: "untrusted header claims HS256",
  claimsBytes: encoder.encode(controlJson),
  keyId: "key-a",
  localNode: "node-a",
  now: 1000,
  keys: [controlKey],
};
const authenticated = (claims: Uint8Array): ControlCredentialVerifier => ({
  verify: () => Promise.resolve(claims),
});

// Kills: accepting duplicate, unknown or malformed control claim members, or selecting the signing algorithm from untrusted input.
test("control claims decode strictly and the verifier receives the original bytes and configured key", async () => {
  let calls = 0;
  const verifier: ControlCredentialVerifier = {
    verify: (input) => {
      calls += 1;
      expect(input).toEqual({
        credential: control.credential,
        claimsBytes: control.claimsBytes,
        issuer: controlKey.issuer,
        keyId: controlKey.keyId,
        algorithm: controlKey.algorithm,
      });
      expect(input.claimsBytes).toBe(control.claimsBytes);
      return Promise.resolve(input.claimsBytes);
    },
  };
  expect(decodeControlClaims(control.claimsBytes)).toEqual(controlClaims);
  for (const value of ['"v":1,"v":1', '"v":1,"\\u0076":1', '"v":2', '"extra":0,"v":1']) {
    const claimsBytes = encoder.encode(controlJson.replace('"v":1', value));
    expect(decodeControlClaims(claimsBytes)).toBeUndefined();
    expect(await verifyControlCredential({ ...control, claimsBytes, verifier })).toEqual(
      unauthorized,
    );
  }
  expect(decodeControlClaims(Uint8Array.of(0xff))).toBeUndefined();
  expect(await verifyControlCredential({ ...control, verifier })).toEqual({
    ok: true,
    claims: controlClaims,
  });
  expect(
    await verifyControlCredential({
      ...control,
      keys: [{ ...controlKey, algorithm: "RS256" }],
      verifier: { verify: () => Promise.resolve(undefined) },
    }),
  ).toEqual(unauthorized);
  expect(await verifyControlCredential({ ...control, keyId: "wrong", verifier })).toEqual(
    unauthorized,
  );
  expect(
    await verifyControlCredential({
      ...control,
      claimsBytes: encoder.encode(controlJson.replace("issuer-a", "issuer-b")),
      verifier,
    }),
  ).toEqual(unauthorized);
  expect(calls).toBe(1);
});

// Kills: using the unauthenticated input claims instead of re-decoding verifier output.
test("only re-decoded, authenticated claims authorize control requests", async () => {
  const signedClaims: SandboxClientClaimsV1 = {
    ...controlClaims,
    client: "client-b",
    verbs: ["sandbox.list"],
  };
  expect(
    await verifyControlCredential({
      ...control,
      verifier: authenticated(encoder.encode(JSON.stringify(signedClaims))),
    }),
  ).toEqual({ ok: true, claims: signedClaims });

  for (const invalid of [
    controlJson.replace("issuer-a", "issuer-b"),
    controlJson.replace("cell:sandbox-control", "cell:sandbox-exec"),
    controlJson.replace('"v":1', '"v":1,"v":1'),
    "{",
  ]) {
    expect(
      await verifyControlCredential({
        ...control,
        verifier: authenticated(encoder.encode(invalid)),
      }),
    ).toEqual(unauthorized);
  }
  expect(
    await verifyControlCredential({
      ...control,
      verifier: { verify: () => Promise.reject(new Error("signature check failed")) },
    }),
  ).toEqual(unauthorized);
});

// Kills: forgetting local node audience binding or either configured key scope dimension.
test("authenticated control claims are bound to the local node and key's client and node scope", async () => {
  const verifier = authenticated(control.claimsBytes);
  for (const unscoped of [
    { ...control, localNode: "node-b" },
    { ...control, keys: [{ ...controlKey, clients: ["client-b"] }] },
    { ...control, keys: [{ ...controlKey, nodes: ["node-b"] }] },
  ]) {
    expect(await verifyControlCredential({ ...unscoped, verifier })).toEqual(unauthorized);
  }
  expect(
    await verifyControlCredential({
      ...control,
      keys: [{ ...controlKey, clients: ["client-a"] }],
      verifier: authenticated(
        encoder.encode(JSON.stringify({ ...controlClaims, client: "client-b" })),
      ),
    }),
  ).toEqual(unauthorized);
});

// Kills: allowing control claims outside the 30-second issuance skew, signed lifetime or exclusive expiry.
test("control claim decoding is clock-free and control verification enforces the time window", async () => {
  for (const [iat, exp, now, validLifetime, authorized] of [
    [1030, 1100, 1000, true, true],
    [1031, 1100, 1000, true, false],
    [1000, 1100, 1099, true, true],
    [1000, 1100, 1100, true, false],
    [1000, 1000, 1000, false, false],
    [1000, 1900, 1000, true, true],
    [1000, 1901, 1000, false, false],
  ] as const) {
    const claimsBytes = encoder.encode(JSON.stringify({ ...controlClaims, iat, exp }));
    expect(decodeControlClaims(claimsBytes) !== undefined).toBe(validLifetime);
    const result = await verifyControlCredential({
      ...control,
      now,
      verifier: authenticated(claimsBytes),
    });
    expect(result.ok).toBe(authorized);
  }
});

async function expectKeyRejected(result: Promise<Uint8Array>, message: string): Promise<void> {
  const failure: unknown = await result.catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toHaveProperty("message", expect.stringContaining(message));
}

// Kills: reading undersized or group/world-readable HMAC key files.
test("exec key files require 256 bits and private permissions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cell-node-key-"));
  const path = join(directory, "key");
  try {
    await writeFile(path, secret, { mode: 0o600 });
    expect(await loadExecTokenKey(open.bind(undefined, path))).toHaveLength(32);
    await writeFile(path, new Uint8Array(31), { mode: 0o600 });
    await expectKeyRejected(loadExecTokenKey(open.bind(undefined, path)), "32 to 4096 bytes");
    await writeFile(path, secret, { mode: 0o644 });
    await chmod(path, 0o644);
    await expectKeyRejected(loadExecTokenKey(open.bind(undefined, path)), "private regular file");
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

// Kills: comparing an old token's signed expiry to the renewed lease's mint cap.
test("renewal preserves the old token until its own exclusive expiry", () => {
  let now = 300;
  const store = new LeaseStore(":memory:", () => now);
  try {
    const acquired = store.acquire(
      {
        ...grant,
        id: lease.id,
        client: lease.client,
        ttlS: 300,
        maxTtlS: 600,
      },
      limits,
    );
    expect(acquired.granted).toBe(true);
    const original = store.list(lease.client).leases[0];
    expect(original?.expiresAtS).toBe(600);
    if (original === undefined) throw new Error("Expected a lease");
    const token = issue({ iat: now, exp: original.expiresAtS }, original.expiresAtS);
    now = 350;
    expect(store.renew(lease.id, lease.client, 550)).toMatchObject({
      kind: "renewed",
      expiresAtS: 900,
    });
    const renewed = store.list(lease.client).leases[0];
    if (renewed === undefined) throw new Error("Expected the renewed lease");
    const binding = {
      ...lease,
      id: renewed.id,
      client: renewed.client,
      classId: renewed.class,
      kind: renewed.kind,
      expiresAt: renewed.expiresAtS,
      state: renewed.state,
    };
    const request = { token, key: secret, leaseBinding: binding, verb: "probe" } as const;
    for (const observedAt of [350, 599]) {
      expect(verifyExecToken({ ...request, now: observedAt }).ok).toBe(true);
    }
    expect(verifyExecToken({ ...request, now: 600 })).toEqual(invalidLease);
  } finally {
    store.close();
  }
});

// Kills: ignoring transport identity independently of the signed client and stored lease owner.
test("a valid token and matching lease owner do not replace the authenticated transport client", () => {
  const binding = { ...lease, authenticatedClient: "client-b" };
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      leaseBinding: binding,
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
});

// Kills: granting by signed permissions alone, or ignoring the separate maintenance grant for gc.
test("successful exec verification requires the live verb and maintenance grants", () => {
  expect(
    verifyExecToken({
      token: issue(),
      key: secret,
      leaseBinding: { ...lease, liveVerbs: ["hello", "version"] },
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(reject);
  const token = issue({ verbs: [...grants, "gc"] });
  const request = { token, key: secret, verb: "gc", now: 1000 } as const;
  const live = { ...lease, liveVerbs: [...grants, "gc"] } as const;
  expect(verifyExecToken({ ...request, leaseBinding: live })).toEqual(reject);
  expect(
    verifyExecToken({ ...request, leaseBinding: { ...live, maintenanceGranted: true } }).ok,
  ).toBe(true);
});

// Kills: treating released or expired leases as live before their recorded expiry.
test.each(["released", "expired"] as const)(
  "a lease in state %s cannot authorize before its deadline",
  (state) => {
    const binding = { ...lease, state };
    expect(
      verifyExecToken({
        token: issue(),
        key: secret,
        leaseBinding: binding,
        verb: "probe",
        now: 1000,
      }),
    ).toEqual(invalidLease);
  },
);

// Kills: checking a verb grant before preemption or exposing preemption to an unauthenticated client.
test("preemption is distinct and ordered between token binding and verb grants", () => {
  const request = { token: issue(), key: secret, verb: "exec", now: 1000 } as const;
  const preempted = { ...lease, state: "preempted" } as const;
  expect(verifyExecToken({ ...request, leaseBinding: preempted })).toEqual({
    ok: false,
    code: "preempted",
    message: "Lease preempted",
  });
  expect(
    verifyExecToken({
      ...request,
      leaseBinding: { ...preempted, authenticatedClient: "client-b" },
    }),
  ).toEqual(invalidLease);
  expect(verifyExecToken({ ...request, leaseBinding: preempted, now: 1200 })).toEqual(invalidLease);
});

// Kills: reading oversized key material instead of bounding the provisioned file.
test("key loading refuses an oversized key file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cell-node-key-"));
  const path = join(directory, "key");
  try {
    const maxSize = new Uint8Array(4096);
    await writeFile(path, maxSize, { mode: 0o600 });
    expect(await loadExecTokenKey(open.bind(undefined, path))).toEqual(maxSize);
    await writeFile(path, new Uint8Array(4097), { mode: 0o600 });
    await expectKeyRejected(loadExecTokenKey(open.bind(undefined, path)), "32 to 4096 bytes");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Kills: redacting a field label but leaving its short opaque value.
test.each([
  "key: ",
  "key=",
  "key = ",
  "secret: ",
  "Authorization: Bearer ",
  "Authorization: Basic ",
])("redacts the value after %s", (prefix) => {
  const value = ["hunter", "2"].join("");
  const redacted = redactCredentials(`before ${prefix}${value} after`);
  expect(redacted).not.toContain(value);
  expect(redacted).toContain("before ");
  expect(redacted).toContain(" after");
});

// Kills: dropping the mint-time equality check or accepting an undersized HMAC key.
test("minting alone requires the exact lease cap and a 256-bit minimum key", () => {
  expect(() => issue({ exp: 1199 })).toThrow("expiry");
  expect(() => issue({ exp: 1201 })).toThrow("expiry");
  expect(() => issue({ exp: 1901 }, 2000)).toThrow("lifetime");
  const claims = {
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
  } as const;
  const json = JSON.stringify(claims);
  const key = randomBytes(31);
  expect(() =>
    mintExecToken({ claims: { ...claims, verbs: [...grants] }, key, leaseExpiresAt: 1200 }),
  ).toThrow("32 bytes");
  expect(
    verifyExecToken({
      token: signJson(json, key),
      key,
      leaseBinding: lease,
      verb: "probe",
      now: 1000,
    }),
  ).toEqual(invalidLease);
});

// Kills: using a weaker decoder than the contract or requiring a proprietary JSON serialization.
test("MAC-authenticated exec claims follow the shared strict wire decoder", () => {
  const json = JSON.stringify(
    {
      exp: 1200,
      iat: 1000,
      verbs: grants,
      workspaceKey: lease.workspaceKey,
      class: lease.classId,
      kind: lease.kind,
      client: lease.client,
      leaseId: lease.id,
      node: lease.node,
      aud: "cell:sandbox-exec",
      v: 1,
    },
    null,
    2,
  );
  const input = { key: secret, leaseBinding: lease, verb: "probe", now: 1000 } as const;
  expect(verifyExecToken({ ...input, token: signJson(json) }).ok).toBe(true);
  for (const invalid of [
    json.replace('"v": 1', '"v": 1, "\\u0076": 1'),
    json.replace('"v": 1', '"v": 1, "unknown": 1'),
    json.replace('"v": 1', '"v": 2'),
    json.replace("cell:sandbox-exec", "cell:sandbox-control"),
  ]) {
    expect(verifyExecToken({ ...input, token: signJson(invalid) })).toEqual(invalidLease);
  }
  const token = issue();
  for (const malformed of [token.slice(0, -1), `${token}=`, `${token}.extra`]) {
    expect(verifyExecToken({ ...input, token: malformed })).toEqual(invalidLease);
  }
});

// Kills: following symlinks, opening twice, accepting nonregular files, or skipping the descriptor's owner.
test("key loading reads from one private regular descriptor owned by the node", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cell-node-key-"));
  const path = join(directory, "key");
  const link = join(directory, "link");
  const openFlags: number[] = [];
  try {
    await writeFile(path, secret, { mode: 0o600 });
    await symlink(path, link);
    expect(
      await loadExecTokenKey((flags) => {
        openFlags.push(flags);
        return open(path, flags);
      }),
    ).toEqual(new Uint8Array(secret));
    await expectKeyRejected(loadExecTokenKey(open.bind(undefined, link)), "Could not open");
    expect(openFlags).toHaveLength(1);
    expect(openFlags[0]).toBe(constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    await expectKeyRejected(loadExecTokenKey(open.bind(undefined, directory)), "regular file");
    await expectKeyRejected(
      loadExecTokenKey(async (flags) => {
        const file = await open(path, flags);
        const stat = file.stat.bind(file);
        return Object.assign(file, {
          stat: async () => {
            const details = await stat();
            return Object.assign(details, { uid: details.uid + 1 });
          },
        });
      }),
      "owned by the node user",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Kills: replacing the shared content policy with opaque-token shape heuristics.
test("redaction and value screening honor the contract credential patterns", () => {
  for (const sentinel of [
    "ghp_" + "a".repeat(22),
    "sk-" + "b".repeat(22),
    ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "),
  ]) {
    expect(isCredentialValue(sentinel)).toBe(true);
    expect(redactCredentials(`error: "${sentinel}"`)).not.toContain(sentinel);
  }
  expect(redactCredentials("ordinary text")).toBe("ordinary text");
});
