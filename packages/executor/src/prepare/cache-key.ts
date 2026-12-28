import type { CacheKey, SandboxKind } from "@cell/contract";

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import type { WorkPacer } from "../workspace/work-pacer.js";

/** Bytes hashed between two chances to yield. */
const HASH_STEP_BYTES = 256 * 1024;
/** What one entry of the patch set costs beside its file, in bytes of hashing. */
const ENTRY_COST = 16 * 1024;

export interface CacheKeyInputs {
  readonly lockfileBytes: Uint8Array;
  readonly bun: string;
  readonly imageDigest: string;
  readonly os: string;
  readonly arch: string;
  readonly kind: SandboxKind;
  readonly registryIdentity: string;
  readonly patchSetDigest: Uint8Array;
}

export interface RegistryConfig {
  readonly default: string;
  readonly scopes: Readonly<Record<string, string>>;
  readonly auth: Readonly<Record<string, string | undefined>>;
}

async function updateBytes(
  hash: ReturnType<typeof createHash>,
  bytes: Uint8Array,
  pacer: WorkPacer,
): Promise<void> {
  for (let start = 0; start < bytes.byteLength; start += HASH_STEP_BYTES) {
    const step = bytes.subarray(start, start + HASH_STEP_BYTES);
    hash.update(step);
    await pacer.spend(step.byteLength);
  }
}

/** The SHA-256 digest of a large input. */
export async function digestBytes(bytes: Uint8Array, pacer: WorkPacer): Promise<Buffer> {
  const hash = createHash("sha256");
  await updateBytes(hash, bytes, pacer);
  return hash.digest();
}

export async function deriveCacheKey(input: CacheKeyInputs, pacer: WorkPacer): Promise<CacheKey> {
  const { lockfileBytes, bun, imageDigest, os, arch, kind, registryIdentity, patchSetDigest } =
    input;
  const encoder = new TextEncoder();
  const fields = [
    ...[bun, imageDigest, os, arch, kind, registryIdentity].map((value) => encoder.encode(value)),
    patchSetDigest,
  ];
  const hash = createHash("sha256").update("cell.prepare.cacheKey.v2\0");
  hash.update(fieldLength(lockfileBytes));
  await updateBytes(hash, lockfileBytes, pacer);
  appendFields(hash, fields);
  return hash.digest("hex");
}

export function derivePrepareNamespace(client: string, kind: SandboxKind): string {
  const hash = createHash("sha256").update("cell.prepare.namespace.v1\0");
  appendFields(hash, [Buffer.from(client, "utf8"), Buffer.from(kind, "utf8")]);
  return hash.digest("hex");
}

/**
 * The per-client content store namespace. Its domain separator differs from the prepare
 * namespace so that a content key can never name a dependency cache entry, or the reverse.
 */
export function deriveContentNamespace(client: string, kind: SandboxKind): string {
  const hash = createHash("sha256").update("cell.content.namespace.v1\0");
  appendFields(hash, [Buffer.from(client, "utf8"), Buffer.from(kind, "utf8")]);
  return hash.digest("hex");
}

function fieldLength(field: Uint8Array): Buffer {
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(field.byteLength));
  return length;
}

export function appendFields(
  hash: ReturnType<typeof createHash>,
  fields: readonly Uint8Array[],
): void {
  for (const field of fields) hash.update(fieldLength(field)).update(field);
}

export async function computePatchSetDigest(
  entries: readonly { key: string; path: string; bytes: Uint8Array }[],
  pacer: WorkPacer,
): Promise<Uint8Array> {
  const ordered = entries
    .map(({ key, path, bytes }) => ({ key: Buffer.from(key, "utf8"), path, bytes }))
    .sort((left, right) => Buffer.compare(left.key, right.key));
  const count = Buffer.alloc(8);
  count.writeBigUInt64BE(BigInt(ordered.length));
  const hash = createHash("sha256").update(count);
  // Entries may share a file, so the work must follow the file bytes and not the entry count.
  const fileDigests = new Map<Uint8Array, Uint8Array>();
  for (const { key, path, bytes } of ordered) {
    appendFields(hash, [key, Buffer.from(path, "utf8")]);
    const fileDigest = fileDigests.get(bytes) ?? (await digestBytes(bytes, pacer));
    fileDigests.set(bytes, fileDigest);
    hash.update(fileDigest);
    await pacer.spend(ENTRY_COST);
  }
  return hash.digest();
}

function registryUrl(value: string): URL {
  const url = URL.parse(value);
  if (
    url === null ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("Invalid registry URL");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function comparePairs(left: readonly [string, string], right: readonly [string, string]): number {
  return compareText(left[0], right[0]) || compareText(left[1], right[1]);
}

export function registryIdentity(config: RegistryConfig): string {
  const scopes = Object.entries(config.scopes)
    .map(([scope, url]): [string, string] => [scope, registryUrl(url).href])
    .sort(comparePairs);
  const authModes = new Map<string, "token" | "none">();
  for (const [url, token] of Object.entries(config.auth)) {
    const origin = registryUrl(url).origin;
    if (token !== undefined && token !== "") authModes.set(origin, "token");
    else if (!authModes.has(origin)) authModes.set(origin, "none");
  }
  const auth = [...authModes].sort(comparePairs);
  return createHash("sha256")
    .update(JSON.stringify({ v: 1, default: registryUrl(config.default).href, scopes, auth }))
    .digest("hex");
}
