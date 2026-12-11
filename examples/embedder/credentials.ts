import type { SandboxClientClaimsV1 } from "@cell/contract";
import type { ControlCredentialVerifier, NodeServiceDependencies } from "@cell/node";

import { generateKeyPairSync, type KeyObject, sign, verify } from "node:crypto";

export const clientId = "demo-client";
export const nodeId = "demo-node";
const issuer = "demo-issuer";
const keyId = "demo-key";

type CredentialOptions = Pick<
  NodeServiceDependencies,
  "controlKeys" | "decodeCredential" | "verifier"
>;

function segment(value: string | undefined): Buffer | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const decoded = Buffer.from(value, "base64url");
  return decoded.toString("base64url") === value ? decoded : undefined;
}

function splitBearer(bearer: string): { claimsBytes: Buffer; signature: Buffer } | undefined {
  if (bearer.length > 4096) return undefined;
  const parts = bearer.split(".");
  if (parts.length !== 2) return undefined;
  const claimsBytes = segment(parts[0]);
  const signature = segment(parts[1]);
  if (claimsBytes === undefined || signature?.length !== 64) return undefined;
  return { claimsBytes, signature };
}

function verifierFor(publicKey: KeyObject): ControlCredentialVerifier {
  return {
    verify(input): Promise<Uint8Array | undefined> {
      if (input.issuer !== issuer || input.keyId !== keyId || input.algorithm !== "EdDSA") {
        return Promise.resolve(undefined);
      }
      const decoded = splitBearer(input.credential);
      if (decoded?.claimsBytes.equals(input.claimsBytes) !== true) {
        return Promise.resolve(undefined);
      }
      const valid = verify(null, decoded.claimsBytes, publicKey, decoded.signature);
      return Promise.resolve(valid ? decoded.claimsBytes : undefined);
    },
  };
}

/** The production issuing authority is separate. Only the demo signs in the same process. */
export function issueDemoCredential(): { bearer: string; nodeCredentials: CredentialOptions } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const now = Math.floor(Date.now() / 1000);
  const claims: SandboxClientClaimsV1 = {
    v: 1,
    iss: issuer,
    aud: "cell:sandbox-control",
    node: nodeId,
    client: clientId,
    verbs: ["sandbox.acquire", "sandbox.renew", "sandbox.release"],
    iat: now,
    exp: now + 900,
  };
  const claimsBytes = Buffer.from(JSON.stringify(claims), "utf8");
  const signature = sign(null, claimsBytes, privateKey);
  return {
    bearer: claimsBytes.toString("base64url") + "." + signature.toString("base64url"),
    nodeCredentials: {
      controlKeys: [{ issuer, keyId, algorithm: "EdDSA", clients: [clientId], nodes: [nodeId] }],
      decodeCredential(bearer): ReturnType<CredentialOptions["decodeCredential"]> {
        const decoded = splitBearer(bearer);
        return decoded === undefined ? undefined : { claimsBytes: decoded.claimsBytes, keyId };
      },
      verifier: verifierFor(publicKey),
    },
  };
}
