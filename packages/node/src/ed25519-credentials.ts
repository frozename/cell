import { type KeyObject, verify } from "node:crypto";

import type { ControlPlaneDependencies } from "./control-plane/types.js";

import { type ControlCredentialVerifier, decodeControlClaims } from "./credentials.js";

const maxBearerLength = 4096;
const signatureBytes = 64;

export type Ed25519CredentialKey = {
  readonly issuer: string;
  readonly keyId: string;
  readonly publicKey: KeyObject;
};

type KeyTable = ReadonlyMap<string, ReadonlyMap<string, KeyObject>>;

function keyTable(keys: readonly Ed25519CredentialKey[]): KeyTable {
  const table = new Map<string, Map<string, KeyObject>>();
  for (const { issuer, keyId, publicKey } of keys) {
    // A private key object would also verify, so the type is checked, not only the algorithm.
    if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519") {
      throw new TypeError("Expected Ed25519 public keys for control credentials");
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
