import type { KeyObject } from "node:crypto";

import type { ControlPlaneDependencies } from "./control-plane/types.js";
import type { ControlCredentialVerifier } from "./credentials.js";

export type Ed25519CredentialKey = {
  readonly issuer: string;
  readonly keyId: string;
  readonly publicKey: KeyObject;
};

export function createEd25519CredentialVerifier(
  _keys: readonly Ed25519CredentialKey[],
): ControlCredentialVerifier {
  return { verify: () => Promise.resolve(undefined) };
}

export function createEd25519CredentialDecoder(
  _keys: readonly Ed25519CredentialKey[],
): ControlPlaneDependencies["decodeCredential"] {
  return () => undefined;
}
