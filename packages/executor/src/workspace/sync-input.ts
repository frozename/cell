import {
  hasNoCredentialContentPaced,
  type ManifestEntry,
  type SyncPlanResponse,
} from "@cell/contract";
import { KeyedMap } from "@cell/contract/untrusted";
import { createHash } from "node:crypto";

import type { PlanPin } from "./content.js";
import type { ArchiveEntry } from "./sync-types.js";
import type { WorkPacer } from "./work-pacer.js";

import { paxMilliseconds } from "./mtime.js";
import { entriesByPath } from "./plan.js";
import { SyncQuota, SyncReject } from "./sync-errors.js";
import { maxArchiveWireBytes, maxEntryPayloadBytes } from "./transfer-limits.js";
import { inspections, manifests } from "./validated.js";

/** What a plan is calculated from; it is issued only if none of it has changed since. */
export interface PlanBase {
  readonly generation: number;
  readonly snapshot: ManifestEntry[] | undefined;
  readonly stale: readonly string[];
  readonly needsInspection: boolean;
}

export interface Plan {
  lease: string;
  generation: number;
  response: SyncPlanResponse;
  manifest: ManifestEntry[];
  /** Files the node supplies from the client's content store; absent when the store is off. */
  supplied?: readonly Extract<ManifestEntry, { type: "file" }>[];
  pin?: PlanPin | undefined;
}

export function reject(): never {
  throw new SyncReject();
}

export function validateApplyRequest(planId: string, bytes: number): void {
  if (
    typeof planId !== "string" ||
    planId.length === 0 ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  )
    reject();
  if (bytes > maxArchiveWireBytes) throw new SyncQuota();
}

const hashChunkBytes = 1024 * 1024;

async function sha256Hex(bytes: Uint8Array, pacer: WorkPacer): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < bytes.length; offset += hashChunkBytes) {
    const chunk = bytes.subarray(offset, offset + hashChunkBytes);
    hash.update(chunk);
    await pacer.spend(chunk.length);
  }
  return hash.digest("hex");
}

/**
 * `clean` holds the content that passed for each digest, so repeated content is scanned once, and
 * bytes that several entries share are hashed once too.
 */
async function validateContent(
  data: Uint8Array,
  sha256: string,
  pacer: WorkPacer,
  clean: KeyedMap<string, Uint8Array>,
): Promise<void> {
  if (clean.get(sha256) === data) return;
  if ((await sha256Hex(data, pacer)) !== sha256) reject();
  if (clean.has(sha256)) return;
  if (!(await hasNoCredentialContentPaced(data, pacer.spend))) reject();
  clean.set(sha256, data);
}

function validateEntry(entry: ArchiveEntry, planned: ManifestEntry): void {
  const sparse: unknown = entry.sparse;
  if (
    (entry.type !== "file" && entry.type !== "directory" && entry.type !== "symlink") ||
    entry.type !== planned.type ||
    sparse !== false ||
    typeof entry.mtime !== "string" ||
    !Number.isInteger(entry.mode) ||
    entry.mode < 0 ||
    (planned.type !== "symlink" && entry.mode > 0o777) ||
    entry.size !== planned.size ||
    (planned.type !== "symlink" && entry.mode !== planned.mode) ||
    !(entry.data instanceof Uint8Array) ||
    entry.data.length !== entry.size ||
    (planned.type === "symlink" && entry.link !== planned.link)
  ) {
    reject();
  }
  try {
    if (paxMilliseconds(entry.mtime) !== BigInt(planned.mtime)) reject();
  } catch {
    reject();
  }
}

/** Supplied entries are checked exactly as uploaded ones are, so a store cannot widen a plan. */
export async function validateSupplied(
  plan: Plan,
  entries: readonly ArchiveEntry[],
  pacer: WorkPacer,
): Promise<void> {
  const manifest = await entriesByPath(plan.manifest, pacer);
  const clean = new KeyedMap<string, Uint8Array>();
  for (const entry of entries) {
    const expected = manifest.get(entry.path);
    if (expected === undefined) reject();
    validateEntry(entry, expected);
    await pacer.spend(0);
    if (expected.type === "file") await validateContent(entry.data, expected.sha256, pacer, clean);
  }
}

/** Resolves only once every entry has passed; `pacer` ends it early by throwing at a yield. */
export async function validateArchive(
  plan: Plan,
  entries: readonly ArchiveEntry[],
  bytes: number,
  pacer: WorkPacer,
): Promise<void> {
  const { need } = plan.response;
  const clean = new KeyedMap<string, Uint8Array>();
  const manifest = await entriesByPath(plan.manifest, pacer);
  if (!Array.isArray(entries) || entries.length !== need.length) reject();
  for (const [index, value] of (entries as unknown[]).entries()) {
    if (
      typeof value !== "object" ||
      value === null ||
      !("path" in value) ||
      value.path !== need[index]
    )
      reject();
    const entry = value as ArchiveEntry;
    const expected = manifest.get(entry.path);
    if (expected === undefined) reject();
    validateEntry(entry, expected);
    await pacer.spend(0);
    if (expected.type === "file") await validateContent(entry.data, expected.sha256, pacer, clean);
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0) reject();
}

const arrayIsArray = Array.isArray;
const ownKeys = Reflect.ownKeys;
const getPrototypeOf = Object.getPrototypeOf;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const defineProperty = Object.defineProperty;
const apply = Reflect.apply;
const ByteArray = Uint8Array;
const byteLengthDescriptor = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(ByteArray.prototype),
  "length",
);
const byteLength =
  byteLengthDescriptor === undefined
    ? undefined
    : (Reflect.get(byteLengthDescriptor, "get") as (this: Uint8Array) => number);

function dataDescriptor(value: object, key: string | symbol): PropertyDescriptor {
  const descriptor = getOwnPropertyDescriptor(value, key);
  if (typeof key !== "string" || descriptor === undefined || !("value" in descriptor)) reject();
  return descriptor;
}

function copyBytes(value: object): Uint8Array {
  if (byteLength === undefined) return reject();
  const length = apply(byteLength, value, []) as number;
  // Validation is separated from installation by async workspace mutation, so the caller
  // could otherwise change the validated bytes. This is the one retained payload copy.
  // Integer-indexed elements cannot be accessors; ignore all expando properties.
  const result = new ByteArray(length);
  for (let index = 0; index < length; index += 1) result[index] = (value as Uint8Array)[index] ?? 0;
  return result;
}

/** Copies one own property per step. */
function* copySteps(value: object, array: boolean): Generator<undefined, unknown, undefined> {
  const result: unknown[] | Record<string, unknown> = array ? [] : {};
  for (const key of ownKeys(value)) {
    const descriptor = dataDescriptor(value, key);
    if (array && key === "length") continue;
    defineProperty(result, key, {
      value: copyInput(descriptor.value as unknown),
      enumerable: descriptor.enumerable === true,
      writable: true,
      configurable: true,
    });
    yield;
  }
  if (array) (result as unknown[]).length = (value as unknown[]).length;
  return result;
}

function copyObject(value: object, array: boolean): unknown {
  const steps = copySteps(value, array);
  let step = steps.next();
  while (step.done !== true) step = steps.next();
  return step.value;
}

function copyInput(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : reject();
  if (typeof value !== "object") return reject();
  const prototype: unknown = getPrototypeOf(value);
  if (prototype === ByteArray.prototype) return copyBytes(value);
  const array = arrayIsArray(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return reject();
  return copyObject(value, array);
}

function orReject<T>(copy: () => T): T {
  try {
    return copy();
  } catch {
    return reject();
  }
}

function canonicalInput(value: unknown): unknown {
  return orReject(() => copyInput(value));
}

function ignoreLinkMode(item: unknown): void {
  if (
    typeof item !== "object" ||
    item === null ||
    !("type" in item) ||
    item.type !== "symlink" ||
    !hasOwn(item, "mode")
  )
    return;
  const mode: unknown = Reflect.get(item, "mode");
  if (!Number.isInteger(mode) || typeof mode !== "number" || mode < 0 || mode > 0o777) reject();
  defineProperty(item, "mode", { value: 0 });
}

/**
 * A copy of a caller's entries that the caller can no longer reach. The event loop is yielded
 * between entries, and each is copied whole between two yields.
 */
async function entriesInput(value: unknown, pacer: WorkPacer): Promise<unknown> {
  if (!arrayIsArray(value) || getPrototypeOf(value) !== Array.prototype) return reject();
  const steps = orReject(() => copySteps(value, true));
  let step = orReject(() => steps.next());
  while (step.done !== true) {
    await pacer.spend(0);
    step = orReject(() => steps.next());
  }
  const copy = step.value as unknown[];
  for (const item of copy) {
    ignoreLinkMode(item);
    await pacer.spend(0);
  }
  return copy;
}

/** `pacer` ends the validation early by throwing at a yield. */
export async function validateDesiredManifest(
  value: unknown,
  pacer: WorkPacer,
): Promise<ManifestEntry[]> {
  const known = manifests.known(value);
  if (known === undefined)
    return (await manifests.parse(await entriesInput(value, pacer), pacer)) ?? reject();
  if (!known.some(({ type, mode }) => type === "symlink" && mode !== 0)) return known;
  return manifests.mark(
    known.map((entry) => (entry.type === "symlink" ? { ...entry, mode: 0 } : entry)),
  );
}

export async function validateInspected(
  value: unknown,
  pacer: WorkPacer,
): Promise<ManifestEntry[]> {
  const input = inspections.known(value) ?? (await entriesInput(value, pacer));
  return (await inspections.parse(input, pacer)) ?? reject();
}

export function canonicalArchive(value: unknown): { bytes: number; entries: ArchiveEntry[] } {
  const copy = canonicalInput(value);
  if (
    typeof copy !== "object" ||
    copy === null ||
    !("bytes" in copy) ||
    !("entries" in copy) ||
    !arrayIsArray(copy.entries)
  )
    reject();
  return { bytes: copy.bytes as number, entries: copy.entries as ArchiveEntry[] };
}

/** Adds the declared entry sizes to `supplied`, refusing the first that passes the payload limit. */
export function payloadBytes(entries: readonly unknown[], supplied: number): number {
  let total = supplied;
  for (const entry of entries) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("size" in entry) ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0
    )
      reject();
    total += entry.size;
    if (total > maxEntryPayloadBytes) throw new SyncQuota();
  }
  return total;
}
