import type { SandboxClientClaimsV1 } from "@cell/contract";

import {
  createEd25519CredentialDecoder,
  createEd25519CredentialVerifier,
  type NodeServiceDependencies,
} from "@cell/node";
import { generateKeyPairSync, sign } from "node:crypto";

export const clientId = "demo-client";
export const nodeId = "demo-node";
const issuer = "demo-issuer";
const keyId = "demo-key";

type CredentialOptions = Pick<
  NodeServiceDependencies,
  "controlKeys" | "decodeCredential" | "verifier"
>;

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
  const keys = [{ issuer, keyId, publicKey }];
  return {
    bearer: claimsBytes.toString("base64url") + "." + signature.toString("base64url"),
    nodeCredentials: {
      controlKeys: [{ issuer, keyId, algorithm: "EdDSA", clients: [clientId], nodes: [nodeId] }],
      decodeCredential: createEd25519CredentialDecoder(keys),
      verifier: createEd25519CredentialVerifier(keys),
    },
  };
}
