import type { ManifestEntry, Resources, SandboxKind } from "@cell/contract";

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import type { InspectedEntry } from "../workspace/inspection.js";
import type { WorkPacer } from "../workspace/work-pacer.js";

import { appendFields } from "../prepare/cache-key.js";
import { classifyInspection } from "../workspace/inspection.js";
import { inByteOrder } from "../workspace/path-order.js";
import { entriesByPath } from "../workspace/plan.js";
import { SyncReject } from "../workspace/sync-errors.js";

/** Identity of everything outside the workspace that the check runs with. */
export interface ActionToolchain {
  readonly bun: string;
  readonly imageDigest: string;
  readonly os: string;
  readonly arch: string;
}

/** The prepared dependency view mounted into the unit beside the synced workspace. */
export interface ActionDependencyView {
  readonly namespace: string;
  /** Lowercase hex sha256 prepare cache key, covering the lockfile, patches and registry. */
  readonly cacheKey: string;
  /**
   * Lowercase hex sha256 of the filled tree's manifest, as the cache store recorded it for the
   * entry that was mounted. A refill that does not reproduce exactly keeps the prepare key but
   * records a different manifest, so it never reuses a pass recorded against the earlier fill.
   */
  readonly manifestSha256: string;
  readonly members: readonly string[];
}

export interface ActionKeyInputs {
  readonly kind: SandboxKind;
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  /** The complete child environment; the child sees nothing else. */
  readonly env: Readonly<Record<string, string>>;
  /** Base64 stdin as requested, or null for none. */
  readonly stdin: string | null;
  /** The effective limits the child runs under, including the requested deadline and output cap. */
  readonly limits: Readonly<Resources>;
  readonly toolchain: ActionToolchain;
  /** Lowercase hex sha256 of the workspace tree the check reads, from deriveInputTreeDigest. */
  readonly inputTreeDigest: string;
  /** The client or tenant the result belongs to. Results are never shared across scopes. */
  readonly scope: string;
  /** The dependency view mounted into the unit, or null when none is mounted. */
  readonly dependencies: ActionDependencyView | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function text(value: string): Uint8Array {
  return Buffer.from(value, "utf8");
}

function count(length: number): Uint8Array {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(length));
  return bytes;
}

function byName<T>(left: readonly [string, T], right: readonly [string, T]): number {
  return Buffer.compare(text(left[0]), text(right[0]));
}

// A missing view and a present one are tagged apart, so no view can collide with an empty one.
function dependencyFields(view: ActionDependencyView | null): Uint8Array[] {
  if (view === null) return [count(0)];
  const members = view.members.map(text).sort((left, right) => Buffer.compare(left, right));
  return [
    count(1),
    text(view.namespace),
    text(view.cacheKey),
    text(view.manifestSha256),
    count(members.length),
    ...members,
  ];
}

// Each list is preceded by its length so that adjacent lists cannot trade elements.
function fields(input: ActionKeyInputs): Uint8Array[] {
  const env = Object.entries(input.env).sort(byName);
  const limits = Object.entries(input.limits)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .sort(byName);
  const { bun, imageDigest, os, arch } = input.toolchain;
  return [
    text(input.kind),
    count(input.argv.length),
    ...input.argv.map(text),
    text(input.cwd),
    count(env.length),
    ...env.flatMap(([name, value]) => [text(name), text(value)]),
    input.stdin === null ? count(0) : count(1),
    text(input.stdin ?? ""),
    count(limits.length),
    ...limits.flatMap(([name, value]) => [text(name), text(String(value))]),
    ...[bun, imageDigest, os, arch].map(text),
    text(input.inputTreeDigest),
    text(input.scope),
    ...dependencyFields(input.dependencies),
  ];
}

function complete(input: ActionKeyInputs): boolean {
  const { bun, imageDigest, os, arch } = input.toolchain;
  return (
    SHA256_HEX.test(input.inputTreeDigest) &&
    input.scope !== "" &&
    (input.dependencies === null ||
      (SHA256_HEX.test(input.dependencies.cacheKey) &&
        SHA256_HEX.test(input.dependencies.manifestSha256))) &&
    [bun, imageDigest, os, arch].every((value) => value !== "") &&
    Object.values(input.limits).every((value) => value === undefined || Number.isFinite(value))
  );
}

/**
 * Derive the v2 action key of a hermetic check, or undefined when an input is missing or malformed.
 * Undefined means the result must not be looked up or recorded. v2 added the dependency view's
 * recorded manifest digest.
 *
 * The host kernel and CPU are outside the key, as in most action caches: a check that reads /proc,
 * runs uname or depends on CPU features is not hermetic and must not be cached. The cache is held
 * in the memory of one executor process and is never persisted or shared between nodes, so every
 * entry was recorded on the kernel and CPU that serve it. A kernel upgrade needs a reboot, which
 * empties the cache; a live migration of the host to a different CPU is not detected.
 */
export function deriveActionKey(input: ActionKeyInputs): string | undefined {
  if (!complete(input)) return undefined;
  const hash = createHash("sha256").update("cell.exec.actionKey.v2\0");
  appendFields(hash, fields(input));
  return hash.digest("hex");
}

function manifestFields(entry: ManifestEntry): Uint8Array[] {
  return [
    text(entry.path),
    text(entry.type),
    ...[entry.size, entry.mtime, entry.mode].map((value) => text(String(value))),
    text(entry.type === "file" ? entry.sha256 : ""),
    text(entry.type === "symlink" ? entry.link : ""),
  ];
}

async function classified(
  inspected: readonly InspectedEntry[],
  pacer: WorkPacer,
): Promise<ManifestEntry[] | undefined> {
  try {
    const { entries, stale } = await classifyInspection(inspected, pacer);
    return stale.length === 0 ? entries : undefined;
  } catch (error) {
    if (error instanceof SyncReject) return undefined;
    throw error;
  }
}

/**
 * Digest the workspace tree a unit inspection reports, or undefined when the inspection holds an
 * entry the manifest cannot describe. Content, size, mode, mtime and symlink targets all count.
 * mountpoints names the empty dependency mount point directories the inspection reported as
 * protected rows; they are keyed by path, the views mounted on them by the dependency view.
 * The event loop is yielded during the work, and `pacer` ends it early by throwing at a yield.
 */
export async function deriveInputTreeDigest(
  inspected: readonly InspectedEntry[],
  pacer: WorkPacer,
  mountpoints: readonly string[] = [],
): Promise<string | undefined> {
  const entries = await classified(inspected, pacer);
  if (entries === undefined) return undefined;
  const byPath = await entriesByPath(entries, pacer);
  const hash = createHash("sha256").update("cell.exec.inputTree.v2\0");
  appendFields(hash, [count(entries.length)]);
  for (const path of await inByteOrder(byPath.keys(), pacer)) {
    const entry = byPath.get(path);
    if (entry !== undefined) appendFields(hash, manifestFields(entry));
    await pacer.spend(path.length);
  }
  appendFields(hash, [count(mountpoints.length)]);
  appendFields(hash, (await inByteOrder(mountpoints, pacer)).map(text));
  return hash.digest("hex");
}
