import {
  type DataPlaneVerb,
  ExecTokenSchema,
  matchesCappedExecExpiry,
  type SandboxClientClaimsV1,
  SandboxClientClaimsV1Schema,
  type SandboxExecClaimsV1,
  SandboxExecClaimsV1Schema,
} from "@cell/contract";
import { createHmac, timingSafeEqual } from "node:crypto";

const tagBytes = 32;
const maxLifetimeS = 900;
const controlSkewS = 30;
const utf8 = new TextDecoder("utf-8", { fatal: true });

type ExecLeaseBinding = {
  readonly id: string;
  readonly client: string;
  readonly node: string;
  readonly kind: string;
  readonly classId: string;
  readonly workspaceKey: string;
  readonly expiresAt: number;
};

export type ExecTokenVerification =
  | { readonly ok: true; readonly claims: SandboxExecClaimsV1 }
  | { readonly ok: false; readonly error: "lease_invalid" | "reject" };

export type ControlSignatureAlgorithm =
  "EdDSA" | "ES256" | "ES384" | "ES512" | "PS256" | "PS384" | "PS512" | "RS256" | "RS384" | "RS512";

function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function decodeCanonicalBase64Url(segment: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return undefined;
  const decoded = Buffer.from(segment, "base64url");
  return encodeBase64Url(decoded) === segment ? decoded : undefined;
}

function validMac(key: Uint8Array, payload: string, encodedTag: string): boolean {
  const received = decodeCanonicalBase64Url(encodedTag);
  if (received?.byteLength !== tagBytes) return false;
  const expected = createHmac("sha256", key).update(payload, "ascii").digest();
  return timingSafeEqual(expected, received);
}

function uniqueJsonMembers(json: string): boolean {
  const members = new Set<string>();
  for (const match of json.matchAll(/"(?:\\.|[^"\\])*"/g)) {
    if (
      !json
        .slice(match.index + match[0].length)
        .trimStart()
        .startsWith(":")
    )
      continue;
    let key: unknown;
    try {
      key = JSON.parse(match[0]);
    } catch {
      return false;
    }
    if (typeof key !== "string" || members.has(key)) return false;
    members.add(key);
  }
  return true;
}

export function mintExecToken(input: {
  readonly key: Uint8Array;
  readonly claims: SandboxExecClaimsV1;
  readonly leaseExpiresAt: number;
}): string {
  if (input.key.byteLength < tagBytes)
    throw new Error("Exec token key must contain at least 32 bytes");
  const parsed = SandboxExecClaimsV1Schema.parse(input.claims);
  if (!matchesCappedExecExpiry(parsed, input.leaseExpiresAt)) {
    throw new Error("Exec token expiry must match the lease cap");
  }
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(parsed)));
  const tag = createHmac("sha256", input.key).update(payload, "ascii").digest();
  return `${payload}.${encodeBase64Url(tag)}`;
}

export function verifyExecToken(input: {
  readonly token: string;
  readonly key: Uint8Array;
  readonly lease: ExecLeaseBinding | undefined;
  readonly verb: DataPlaneVerb;
  readonly now: number;
}): ExecTokenVerification {
  const [payload, encodedTag, ...extra] = input.token.split(".");
  if (
    payload === undefined ||
    encodedTag === undefined ||
    extra.length > 0 ||
    input.key.byteLength < tagBytes ||
    !validMac(input.key, payload, encodedTag)
  ) {
    return { ok: false, error: "lease_invalid" };
  }
  const bytes = decodeCanonicalBase64Url(payload);
  if (bytes === undefined || !ExecTokenSchema.safeParse(`${payload}.${encodedTag}`).success) {
    return { ok: false, error: "lease_invalid" };
  }
  try {
    const json = utf8.decode(bytes);
    if (!uniqueJsonMembers(json)) return { ok: false, error: "lease_invalid" };
    const parsed = SandboxExecClaimsV1Schema.safeParse(JSON.parse(json) as unknown);
    if (!parsed.success) return { ok: false, error: "lease_invalid" };
    const claims = parsed.data;
    if (JSON.stringify(claims) !== json) return { ok: false, error: "lease_invalid" };
    return verifyExecClaims(input, claims);
  } catch {
    return { ok: false, error: "lease_invalid" };
  }
}

function verifyExecClaims(
  input: {
    readonly lease: ExecLeaseBinding | undefined;
    readonly verb: DataPlaneVerb;
    readonly now: number;
  },
  claims: SandboxExecClaimsV1,
): ExecTokenVerification {
  const lease = input.lease;
  if (
    lease?.id === undefined ||
    claims.node !== lease.node ||
    claims.leaseId !== lease.id ||
    claims.client !== lease.client ||
    claims.kind !== lease.kind ||
    claims.class !== lease.classId ||
    claims.workspaceKey !== lease.workspaceKey ||
    claims.iat > input.now ||
    input.now >= claims.exp ||
    input.now >= lease.expiresAt ||
    !matchesCappedExecExpiry(claims, lease.expiresAt)
  ) {
    return { ok: false, error: "lease_invalid" };
  }
  if (!claims.verbs.includes(input.verb)) return { ok: false, error: "reject" };
  return { ok: true, claims };
}

export function decodeControlClaims(json: string, now?: number): SandboxClientClaimsV1 | undefined {
  if (!uniqueJsonMembers(json)) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    const parsed = SandboxClientClaimsV1Schema.safeParse(value);
    if (!parsed.success) return undefined;
    const claims = parsed.data;
    if (
      now !== undefined &&
      (claims.iat > now + controlSkewS ||
        now >= claims.exp ||
        claims.exp - claims.iat > maxLifetimeS)
    )
      return undefined;
    return claims;
  } catch {
    return undefined;
  }
}

export interface ControlCredentialVerifier {
  verify(input: {
    readonly credential: string;
    readonly claims: SandboxClientClaimsV1;
    readonly keyId: string;
    readonly algorithm: ControlSignatureAlgorithm;
  }): Promise<boolean>;
}

export async function verifyControlCredential(input: {
  readonly credential: string;
  readonly claimsJson: string;
  readonly keyId: string;
  readonly now: number;
  readonly keys: readonly {
    readonly issuer: string;
    readonly keyId: string;
    readonly algorithm: ControlSignatureAlgorithm;
  }[];
  readonly verifier: ControlCredentialVerifier;
}): Promise<
  | { readonly ok: true; readonly claims: SandboxClientClaimsV1 }
  | { readonly ok: false; readonly error: "Unauthorized" }
> {
  const claims = decodeControlClaims(input.claimsJson, input.now);
  const configured =
    claims === undefined
      ? undefined
      : input.keys.find((key) => key.issuer === claims.iss && key.keyId === input.keyId);
  if (claims === undefined || configured?.keyId !== input.keyId) {
    return { ok: false, error: "Unauthorized" };
  }
  let verified: boolean;
  try {
    verified = await input.verifier.verify({
      credential: input.credential,
      claims,
      keyId: configured.keyId,
      algorithm: configured.algorithm,
    });
  } catch {
    return { ok: false, error: "Unauthorized" };
  }
  if (!verified || claims.iss !== configured.issuer) {
    return { ok: false, error: "Unauthorized" };
  }
  return { ok: true, claims };
}

export async function loadExecTokenSecret(path: string): Promise<Uint8Array> {
  const file = Bun.file(path);
  const details = await file.stat();
  if (!details.isFile() || (details.mode & 0o077) !== 0) {
    throw new Error("Exec token key file must be a private regular file");
  }
  const secret = new Uint8Array(await file.arrayBuffer());
  if (secret.byteLength < tagBytes)
    throw new Error("Exec token key must contain at least 32 bytes");
  return new Uint8Array(secret);
}

export function isCredentialValue(value: string): boolean {
  const segments = value.split(".");
  const token =
    (segments.length === 2 && (segments[1]?.length ?? 0) === 43) ||
    (segments.length === 3 && (segments[1]?.length ?? 0) >= 8);
  return (
    (token && segments.every((segment) => /^[A-Za-z0-9_-]+$/.test(segment))) ||
    value.toLowerCase().startsWith("bearer ") ||
    value.toLowerCase().startsWith("authorization:") ||
    /(?:token|credential|secret|api[_-]?key)\s*[:=]/i.test(value)
  );
}

export function redactCredentials(value: string): string {
  let skipWords = 0;
  return value
    .split(/(\s+)/)
    .map((part) => {
      if (/^\s+$/.test(part)) return part;
      if (skipWords > 0) {
        skipWords -= 1;
        return "[REDACTED]";
      }
      const normalized = part.toLowerCase();
      if (normalized === "authorization:" || normalized === "authorization=") {
        skipWords = 2;
        return "[REDACTED]";
      }
      if (normalized === "bearer") {
        skipWords = 1;
        return "[REDACTED]";
      }
      if (/(?:token|credential|secret|api[_-]?key)[:=]/i.test(part)) return "[REDACTED]";
      const pieces = part.split(/[^A-Za-z0-9_.-]+/);
      return pieces.some(isCredentialValue) ? "[REDACTED]" : part;
    })
    .join("");
}
