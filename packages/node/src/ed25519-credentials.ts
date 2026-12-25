import { type KeyObject, verify } from "node:crypto";

import type { ControlPlaneDependencies } from "./control-plane/types.js";

import { type ControlCredentialVerifier, decodeControlClaims } from "./credentials.js";

const maxBearerLength = 4096;
const signatureBytes = 64;
const publicKeyBytes = 32;

/**
 * Every 32-byte encoding of the eight points whose order divides the cofactor 8, with the sign bit
 * cleared. No key generation yields one, and a signature under such a key does not show that
 * anyone holds a private key. The test derives the same set from the curve equation.
 */
const smallOrderEncodings: ReadonlySet<string> = new Set([
  // y = 0, order 4
  "0000000000000000000000000000000000000000000000000000000000000000",
  // y = 1, order 1
  "0100000000000000000000000000000000000000000000000000000000000000",
  // The two y values of order 8, each the negative of the other
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  // y = p - 1, order 2
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  // y = p and y = p + 1, the non-canonical encodings of 0 and 1
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

export type Ed25519CredentialKey = {
  readonly issuer: string;
  readonly keyId: string;
  readonly publicKey: KeyObject;
};

type KeyTable = ReadonlyMap<string, ReadonlyMap<string, KeyObject>>;

function isSmallOrder(publicKey: KeyObject): boolean {
  // An Ed25519 SPKI ends with the raw key (RFC 8410), whose top bit is the sign of x.
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-publicKeyBytes);
  const y = Buffer.from(raw);
  y.writeUInt8(y.readUInt8(publicKeyBytes - 1) & 0x7f, publicKeyBytes - 1);
  return smallOrderEncodings.has(y.toString("hex"));
}

function keyTable(keys: readonly Ed25519CredentialKey[]): KeyTable {
  const table = new Map<string, Map<string, KeyObject>>();
  for (const { issuer, keyId, publicKey } of keys) {
    // A private key object would also verify, so the type is checked, not only the algorithm.
    if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519") {
      throw new TypeError("Expected Ed25519 public keys for control credentials");
    }
    if (isSmallOrder(publicKey)) {
      throw new TypeError("Expected no small-order Ed25519 public keys for control credentials");
    }
    const issuerKeys = table.get(issuer) ?? new Map<string, KeyObject>();
    if (issuerKeys.has(keyId)) {
      throw new TypeError("Expected one control credential key per issuer and key ID");
    }
    issuerKeys.set(keyId, publicKey);
    table.set(issuer, issuerKeys);
  }
  return table;
}

function segment(value: string | undefined): Buffer | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const decoded = Buffer.from(value, "base64url");
  // Re-encoding rejects padding, the standard alphabet and non-canonical trailing bits.
  return decoded.toString("base64url") === value ? decoded : undefined;
}

/** base64url(claims) + "." + base64url(64-byte signature), unpadded, at most 4096 characters. */
function splitBearer(bearer: string): { claimsBytes: Buffer; signature: Buffer } | undefined {
  if (bearer.length > maxBearerLength) return undefined;
  const parts = bearer.split(".");
  if (parts.length !== 2) return undefined;
  const claimsBytes = segment(parts[0]);
  const signature = segment(parts[1]);
  if (claimsBytes === undefined || signature?.length !== signatureBytes) return undefined;
  return { claimsBytes, signature };
}

/**
 * Reference `ControlCredentialVerifier` for Ed25519 keys and the bearer encoding above. It holds
 * public keys only and returns the signed bytes decoded from the credential, never the caller's.
 */
export function createEd25519CredentialVerifier(
  keys: readonly Ed25519CredentialKey[],
): ControlCredentialVerifier {
  const table = keyTable(keys);
  return {
    verify(input): Promise<Uint8Array | undefined> {
      if (input.algorithm !== "EdDSA") return Promise.resolve(undefined);
      const publicKey = table.get(input.issuer)?.get(input.keyId);
      if (publicKey === undefined) return Promise.resolve(undefined);
      const decoded = splitBearer(input.credential);
      if (decoded?.claimsBytes.equals(input.claimsBytes) !== true) {
        return Promise.resolve(undefined);
      }
      const valid = verify(null, decoded.claimsBytes, publicKey, decoded.signature);
      return Promise.resolve(valid ? decoded.claimsBytes : undefined);
    },
  };
}

/**
 * The matching `decodeCredential`. The bearer carries no key ID, so the decoder names the key,
 * among those configured for the unverified `iss`, whose signature verifies. That keeps two keys
 * of one issuer usable during a rotation. The result is still untrusted: the verifier checks the
 * signature again against the key the node's configuration selects.
 */
export function createEd25519CredentialDecoder(
  keys: readonly Ed25519CredentialKey[],
): ControlPlaneDependencies["decodeCredential"] {
  const table = keyTable(keys);
  return (bearer) => {
    const decoded = splitBearer(bearer);
    if (decoded === undefined) return undefined;
    const issuer = decodeControlClaims(decoded.claimsBytes)?.iss;
    if (issuer === undefined) return undefined;
    for (const [keyId, publicKey] of table.get(issuer) ?? []) {
      if (verify(null, decoded.claimsBytes, publicKey, decoded.signature)) {
        return { claimsBytes: decoded.claimsBytes, keyId };
      }
    }
    return undefined;
  };
}
