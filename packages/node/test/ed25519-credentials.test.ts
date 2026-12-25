import type { SandboxClientClaimsV1 } from "@cell/contract";

import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";

import {
  type ControlCredentialKey,
  type ControlCredentialVerifier,
  verifyControlCredential,
} from "../src/credentials.js";
import {
  createEd25519CredentialDecoder,
  createEd25519CredentialVerifier,
  type Ed25519CredentialKey,
} from "../src/ed25519-credentials.js";

type VerifyInput = Parameters<ControlCredentialVerifier["verify"]>[0];

const issuer = "issuer-a";
const keyId = "key-a";
const claims: SandboxClientClaimsV1 = {
  v: 1,
  iss: issuer,
  aud: "cell:sandbox-control",
  node: "node-a",
  client: "client-a",
  verbs: ["sandbox.offer"],
  iat: 1000,
  exp: 1100,
};
const encoder = new TextEncoder();
const unauthorized = { ok: false, code: "UNAUTHORIZED", message: "Unauthorized" } as const;

function keyPair(): { privateKey: KeyObject; publicKey: KeyObject } {
  return generateKeyPairSync("ed25519");
}

function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function bearerFor(claimsBytes: Uint8Array, privateKey: KeyObject): string {
  return `${encode(claimsBytes)}.${encode(sign(null, claimsBytes, privateKey))}`;
}

function issued(signed: SandboxClientClaimsV1 = claims): {
  privateKey: KeyObject;
  key: Ed25519CredentialKey;
  verifier: ControlCredentialVerifier;
  input: VerifyInput;
} {
  const { privateKey, publicKey } = keyPair();
  const claimsBytes = encoder.encode(JSON.stringify(signed));
  const key = { issuer, keyId, publicKey };
  return {
    privateKey,
    key,
    verifier: createEd25519CredentialVerifier([key]),
    input: {
      credential: bearerFor(claimsBytes, privateKey),
      claimsBytes,
      issuer,
      keyId,
      algorithm: "EdDSA",
    },
  };
}

function flipped(bytes: Uint8Array, index: number): Uint8Array {
  return bytes.map((byte, at) => (at === index ? byte ^ 1 : byte));
}

function segments(credential: string): { claims: string; signature: string } {
  const [claimsSegment, signature, ...rest] = credential.split(".");
  if (claimsSegment === undefined || signature === undefined || rest.length > 0) {
    throw new Error("Expected a two-segment bearer");
  }
  return { claims: claimsSegment, signature };
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

// Kills: returning undefined for a correctly signed credential, or returning the caller's claimsBytes instead of the bytes decoded from the credential.
test("a valid signature returns the exact claims bytes taken from the credential", async () => {
  const { verifier, input } = issued();
  const verified = await verifier.verify(input);
  expect(verified).toEqual(input.claimsBytes);
  expect(verified).not.toBe(input.claimsBytes);
});

// Kills: skipping the Ed25519 check once the caller's bytes match the credential's claims segment.
test("every single flipped claims byte is rejected under the original signature", async () => {
  const { verifier, input } = issued();
  expect(await verifier.verify(input)).toEqual(input.claimsBytes);
  const { signature } = segments(input.credential);
  for (const index of input.claimsBytes.keys()) {
    const claimsBytes = flipped(input.claimsBytes, index);
    const credential = `${encode(claimsBytes)}.${signature}`;
    expect(await verifier.verify({ ...input, claimsBytes, credential })).toBeUndefined();
  }
});

// Kills: verifying the credential's own claims segment without comparing it to the caller's claimsBytes.
test("caller claims bytes that differ from the signed bytes are rejected", async () => {
  const { verifier, input } = issued();
  expect(await verifier.verify(input)).toEqual(input.claimsBytes);
  const claimsBytes = flipped(input.claimsBytes, 0);
  expect(await verifier.verify({ ...input, claimsBytes })).toBeUndefined();
  expect(
    await verifier.verify({ ...input, claimsBytes: input.claimsBytes.subarray(1) }),
  ).toBeUndefined();
});

// Kills: selecting the key by issuer alone, or trying every key of the issuer instead of the named one.
test("the wrong key ID is rejected", async () => {
  const { verifier, key, input } = issued();
  expect(await verifier.verify(input)).toEqual(input.claimsBytes);
  expect(await verifier.verify({ ...input, keyId: "key-b" })).toBeUndefined();

  const rotated = createEd25519CredentialVerifier([
    key,
    { issuer, keyId: "key-b", publicKey: keyPair().publicKey },
  ]);
  expect(await rotated.verify(input)).toEqual(input.claimsBytes);
  expect(await rotated.verify({ ...input, keyId: "key-b" })).toBeUndefined();
});

// Kills: selecting the key by key ID alone, across issuers.
test("the wrong issuer is rejected", async () => {
  const { verifier, key, input } = issued();
  expect(await verifier.verify(input)).toEqual(input.claimsBytes);
  expect(await verifier.verify({ ...input, issuer: "issuer-b" })).toBeUndefined();

  const twoIssuers = createEd25519CredentialVerifier([
    { issuer: "issuer-b", keyId, publicKey: keyPair().publicKey },
    key,
  ]);
  expect(await twoIssuers.verify(input)).toEqual(input.claimsBytes);
  expect(await twoIssuers.verify({ ...input, issuer: "issuer-b" })).toBeUndefined();
});

// Kills: ignoring the configured algorithm and verifying Ed25519 for a key configured as anything else.
test("a different algorithm with the same issuer and key ID is rejected", async () => {
  const { verifier, input } = issued();
  expect(await verifier.verify(input)).toEqual(input.claimsBytes);
  for (const algorithm of [
    "ES256",
    "ES384",
    "ES512",
    "PS256",
    "PS384",
    "PS512",
    "RS256",
    "RS384",
    "RS512",
  ] as const) {
    expect(await verifier.verify({ ...input, algorithm })).toBeUndefined();
  }
});

// Kills: accepting any well-formed 64-byte signature, or one made by a key that is not configured.
test("a signature from an unconfigured key is rejected", async () => {
  const { verifier, input } = issued();
  expect(await verifier.verify(input)).toEqual(input.claimsBytes);
  const credential = bearerFor(input.claimsBytes, keyPair().privateKey);
  expect(await verifier.verify({ ...input, credential })).toBeUndefined();
  const zeroed = `${encode(input.claimsBytes)}.${encode(new Uint8Array(64))}`;
  expect(await verifier.verify({ ...input, credential: zeroed })).toBeUndefined();
});

// Kills: lenient bearer parsing: padding, the standard base64 alphabet, a missing or extra segment, or a signature that is not 64 bytes.
test("only the strict two-segment unpadded base64url encoding is accepted", async () => {
  const { verifier, key, input } = issued();
  const decodeCredential = createEd25519CredentialDecoder([key]);
  expect(await verifier.verify(input)).toEqual(input.claimsBytes);
  expect(decodeCredential(input.credential)).toEqual({ claimsBytes: input.claimsBytes, keyId });

  const bearer = segments(input.credential);
  const signature = Buffer.from(bearer.signature, "base64url");
  for (const credential of [
    `${input.credential}==`,
    `${bearer.claims}=.${bearer.signature}`,
    `${input.credential}.extra`,
    `${input.credential}.`,
    `.${bearer.signature}`,
    bearer.claims,
    `${bearer.claims}.`,
    `${bearer.claims}.${encode(signature.subarray(0, 63))}`,
    `${bearer.claims}.${encode(Buffer.concat([signature, Buffer.alloc(1)]))}`,
    `${bearer.claims}.${signature.toString("base64")}`,
    ` ${input.credential}`,
  ]) {
    expect(await verifier.verify({ ...input, credential })).toBeUndefined();
    expect(decodeCredential(credential)).toBeUndefined();
  }
});

// Kills: dropping or raising the 4096-character bound on the bearer.
test("a bearer longer than 4096 characters is rejected even when correctly signed", async () => {
  const { privateKey, verifier, input } = issued();
  const atBound = new Uint8Array(3006).fill(0x20);
  const overBound = new Uint8Array(3007).fill(0x20);
  const accepted = bearerFor(atBound, privateKey);
  const refused = bearerFor(overBound, privateKey);
  expect(accepted).toHaveLength(4095);
  expect(refused).toHaveLength(4097);
  expect(await verifier.verify({ ...input, credential: accepted, claimsBytes: atBound })).toEqual(
    atBound,
  );
  expect(
    await verifier.verify({ ...input, credential: refused, claimsBytes: overBound }),
  ).toBeUndefined();
});

// Kills: accepting a private key or a key of another algorithm as a configured verification key, or echoing configuration in the error.
test("construction accepts Ed25519 public keys only", () => {
  const { privateKey } = keyPair();
  const { publicKey: ecPublicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { publicKey: x25519PublicKey } = generateKeyPairSync("x25519");
  for (const publicKey of [privateKey, ecPublicKey, x25519PublicKey]) {
    for (const create of [createEd25519CredentialVerifier, createEd25519CredentialDecoder]) {
      const failure = thrown(() => create([{ issuer, keyId, publicKey }]));
      expect(failure).toBeInstanceOf(TypeError);
      expect(failure).toHaveProperty(
        "message",
        "Expected Ed25519 public keys for control credentials",
      );
    }
  }
});

// Curve constants, square root and encoding are those of RFC 8032, sections 5.1 to 5.1.3.
const p = 2n ** 255n - 19n;
const d = mod(-121665n * inverse(121666n));

function mod(value: bigint): bigint {
  return ((value % p) + p) % p;
}

function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let square = mod(base);
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if ((rest & 1n) === 1n) result = mod(result * square);
    square = mod(square * square);
  }
  return result;
}

function inverse(value: bigint): bigint {
  return power(value, p - 2n);
}

function squareRoots(value: bigint): bigint[] {
  const candidate = power(value, (p + 3n) / 8n);
  const roots = [candidate, mod(candidate * power(2n, (p - 1n) / 4n))].filter(
    (root) => mod(root * root - value) === 0n,
  );
  return [...new Set(roots.flatMap((root) => [root, mod(-root)]))];
}

type Point = { x: bigint; y: bigint };

function doubled({ x, y }: Point): Point {
  const cross = d * x * x * y * y;
  return {
    x: mod(2n * x * y * inverse(1n + cross)),
    y: mod((x * x + y * y) * inverse(1n - cross)),
  };
}

/**
 * Orders 1 and 2 have x = 0, so y is 1 or -1. Order 4 doubles to (0, -1), so y is 0. Order 8
 * doubles to y = 0, so x^2 = -y^2, which turns the curve equation into d*y^4 + 2*y^2 - 1 = 0.
 */
function smallOrderPoints(): Point[] {
  const order8 = squareRoots(mod(1n + d)).flatMap((root) =>
    squareRoots(mod((root - 1n) * inverse(d))),
  );
  return [1n, p - 1n, 0n, ...order8].flatMap((y) =>
    squareRoots(mod((y * y - 1n) * inverse(d * y * y + 1n))).map((x) => ({ x, y })),
  );
}

/** Both sign bits of every 255-bit integer that reduces to `y`, canonical or not. */
function encodingsOf(y: bigint): Buffer[] {
  return [y, y + p]
    .filter((value) => value < 2n ** 255n)
    .flatMap((value) => [value, value + 2n ** 255n])
    .map((value) => Buffer.from(value.toString(16).padStart(64, "0"), "hex").reverse());
}

function publicKeyOf(raw: Uint8Array): KeyObject {
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  return createPublicKey({
    key: Buffer.concat([spkiPrefix, raw]),
    format: "der",
    type: "spki",
  });
}

// Kills: dropping the small-order check, any one entry of its list, a non-canonical encoding, or the masking of the sign bit.
test("construction rejects every encoding of the small-order Ed25519 points", () => {
  const points = smallOrderPoints();
  // The cofactor is 8, so eight distinct points that [8] takes to the identity are all of them.
  expect(new Set(points.map(({ x, y }) => `${String(x)},${String(y)}`)).size).toBe(8);
  for (const point of points) {
    expect(doubled(doubled(doubled(point)))).toEqual({ x: 0n, y: 1n });
  }
  const encodings = [...new Set(points.map(({ y }) => y))].flatMap((y) => encodingsOf(y));
  expect(encodings).toHaveLength(14);

  const { publicKey: accepted } = keyPair();
  for (const create of [createEd25519CredentialVerifier, createEd25519CredentialDecoder]) {
    expect(thrown(() => create([{ issuer, keyId, publicKey: accepted }]))).toBeUndefined();
    for (const raw of encodings) {
      const publicKey = publicKeyOf(raw);
      expect(encode(publicKey.export({ format: "der", type: "spki" }).subarray(-32))).toBe(
        encode(raw),
      );
      const failure = thrown(() => create([{ issuer, keyId, publicKey }]));
      expect(failure).toBeInstanceOf(TypeError);
      expect(failure).toHaveProperty(
        "message",
        "Expected no small-order Ed25519 public keys for control credentials",
      );
    }
  }
});

// Kills: letting a later entry silently replace an earlier key with the same issuer and key ID.
test("construction rejects two keys with the same issuer and key ID", () => {
  const entries = [
    { issuer, keyId, publicKey: keyPair().publicKey },
    { issuer, keyId, publicKey: keyPair().publicKey },
  ];
  for (const create of [createEd25519CredentialVerifier, createEd25519CredentialDecoder]) {
    const failure = thrown(() => create(entries));
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).toHaveProperty(
      "message",
      "Expected one control credential key per issuer and key ID",
    );
  }
  expect(
    thrown(() =>
      createEd25519CredentialVerifier([
        { issuer, keyId, publicKey: keyPair().publicKey },
        { issuer: "issuer-b", keyId, publicKey: keyPair().publicKey },
        { issuer, keyId: "key-b", publicKey: keyPair().publicKey },
      ]),
    ),
  ).toBeUndefined();
});

// Kills: a decoder that names a fixed or first key ID instead of the configured key that signed the bearer, which breaks an overlapping key rotation.
test("the decoder names the issuer's configured key that signed the bearer", () => {
  const current = keyPair();
  const next = keyPair();
  const other = keyPair();
  const decodeCredential = createEd25519CredentialDecoder([
    { issuer: "issuer-b", keyId: "key-b", publicKey: next.publicKey },
    { issuer, keyId, publicKey: current.publicKey },
    { issuer, keyId: "key-b", publicKey: next.publicKey },
    { issuer: "issuer-b", keyId, publicKey: other.publicKey },
  ]);
  const claimsBytes = encoder.encode(JSON.stringify(claims));
  expect(decodeCredential(bearerFor(claimsBytes, current.privateKey))).toEqual({
    claimsBytes,
    keyId,
  });
  expect(decodeCredential(bearerFor(claimsBytes, next.privateKey))).toEqual({
    claimsBytes,
    keyId: "key-b",
  });
});

// Kills: a decoder that selects a key outside the configured keys of the unverified issuer, or that names a key for claims the node would not decode.
test("the decoder names no key for an unconfigured issuer, signer or malformed claims", () => {
  const current = keyPair();
  const other = keyPair();
  const decodeCredential = createEd25519CredentialDecoder([
    { issuer, keyId, publicKey: current.publicKey },
    { issuer: "issuer-b", keyId: "key-b", publicKey: other.publicKey },
  ]);
  const claimsBytes = encoder.encode(JSON.stringify(claims));
  expect(decodeCredential(bearerFor(claimsBytes, current.privateKey))).toEqual({
    claimsBytes,
    keyId,
  });
  expect(decodeCredential(bearerFor(claimsBytes, other.privateKey))).toBeUndefined();
  expect(decodeCredential(bearerFor(claimsBytes, keyPair().privateKey))).toBeUndefined();
  const unknownIssuer = encoder.encode(JSON.stringify({ ...claims, iss: "issuer-c" }));
  expect(decodeCredential(bearerFor(unknownIssuer, current.privateKey))).toBeUndefined();
  const malformed = encoder.encode(JSON.stringify({ ...claims, extra: 0 }));
  expect(decodeCredential(bearerFor(malformed, current.privateKey))).toBeUndefined();
  expect(decodeCredential(bearerFor(encoder.encode("{"), current.privateKey))).toBeUndefined();
});

function controlKeyFor(key: Ed25519CredentialKey): ControlCredentialKey {
  return {
    issuer: key.issuer,
    keyId: key.keyId,
    algorithm: "EdDSA",
    clients: ["client-a"],
    nodes: ["node-a"],
  };
}

// Kills: a reference pair the real caller cannot use: a decoder whose output verifyControlCredential cannot match to a configured key, or a verifier whose returned bytes fail the node's strict claims decode.
test("verifyControlCredential authorizes a bearer through the reference decoder and verifier", async () => {
  const { key, verifier, input } = issued();
  const next = keyPair();
  const nextKey = { issuer, keyId: "key-b", publicKey: next.publicKey };
  const decodeCredential = createEd25519CredentialDecoder([key, nextKey]);
  const rotating = createEd25519CredentialVerifier([key, nextKey]);
  const keys = [controlKeyFor(key), controlKeyFor(nextKey)];
  const base = { localNode: "node-a", now: 1000, keys };

  for (const [credential, reference] of [
    [input.credential, verifier],
    [input.credential, rotating],
    [bearerFor(input.claimsBytes, next.privateKey), rotating],
  ] as const) {
    const decoded = decodeCredential(credential);
    expect(decoded).toBeDefined();
    if (decoded === undefined) continue;
    expect(
      await verifyControlCredential({ ...base, ...decoded, credential, verifier: reference }),
    ).toEqual({ ok: true, claims });
  }
});

// Kills: a verifier that authorizes through the real caller with a tampered claim, a foreign signer, the wrong key ID, or a key configured for another algorithm.
test("verifyControlCredential refuses what the reference verifier rejects", async () => {
  const { key, verifier, input } = issued();
  const base = {
    localNode: "node-a",
    now: 1000,
    keys: [controlKeyFor(key)],
    verifier,
    credential: input.credential,
    claimsBytes: input.claimsBytes,
    keyId,
  };
  expect(await verifyControlCredential(base)).toEqual({ ok: true, claims });

  const { signature } = segments(input.credential);
  const tampered = encoder.encode(JSON.stringify({ ...claims, client: "client-b" }));
  expect(
    await verifyControlCredential({
      ...base,
      keys: [{ ...controlKeyFor(key), clients: ["client-a", "client-b"] }],
      claimsBytes: tampered,
      credential: `${encode(tampered)}.${signature}`,
    }),
  ).toEqual(unauthorized);
  expect(
    await verifyControlCredential({
      ...base,
      credential: bearerFor(input.claimsBytes, keyPair().privateKey),
    }),
  ).toEqual(unauthorized);
  expect(
    await verifyControlCredential({
      ...base,
      keys: [{ ...controlKeyFor(key), keyId: "key-b" }],
      keyId: "key-b",
    }),
  ).toEqual(unauthorized);
  expect(
    await verifyControlCredential({
      ...base,
      keys: [{ ...controlKeyFor(key), algorithm: "ES256" }],
    }),
  ).toEqual(unauthorized);
});
