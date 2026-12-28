import {
  isWorkspaceTreePaced,
  type ManifestEntry,
  ManifestEntrySchema,
  SyncPlanResponseSchema,
  workspacePath,
} from "@cell/contract";
import { KeyedSet } from "@cell/contract/untrusted";

import type { WorkPacer } from "./work-pacer.js";

import { inByteOrder } from "./path-order.js";
import { SyncReject } from "./sync-errors.js";
import { inspections, isCheckedInspection } from "./validated.js";

/** What checking and converting a row costs for each character of its path and link target. */
const ROW_COST_PER_CHARACTER = 8;

export type InspectedEntry =
  | { path: string; type: "file"; size: number; mtimeNs: bigint; mode: number; sha256: string }
  | { path: string; type: "directory"; mtimeNs: bigint; mode: number }
  | { path: string; type: "symlink"; mtimeNs: bigint; link: string }
  | { path: string; type: "other" };

function validPath(path: unknown): path is string {
  return SyncPlanResponseSchema.safeParse({ planId: "inspection", need: [], remove: [path] })
    .success;
}

function validShape(value: unknown): value is InspectedEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (!validPath(entry["path"])) return false;
  const keys = Object.keys(entry).sort().join(",");
  if (entry["type"] === "other") return keys === "path,type";
  if (typeof entry["mtimeNs"] !== "bigint") return false;
  if (entry["type"] === "symlink")
    return keys === "link,mtimeNs,path,type" && typeof entry["link"] === "string";
  if (typeof entry["mode"] !== "number" || !Number.isSafeInteger(entry["mode"])) return false;
  if (entry["type"] === "directory") return keys === "mode,mtimeNs,path,type";
  return (
    entry["type"] === "file" &&
    keys === "mode,mtimeNs,path,sha256,size,type" &&
    typeof entry["size"] === "number" &&
    Number.isSafeInteger(entry["size"]) &&
    entry["size"] >= 0 &&
    typeof entry["sha256"] === "string" &&
    /^[0-9a-f]{64}$/.test(entry["sha256"])
  );
}

// The path's grammar is already checked, so only its lengths can be refused here.
function withinPathLimits(path: string): boolean {
  return workspacePath.safeParse(path).success;
}

function convert(entry: InspectedEntry): ManifestEntry | undefined {
  // An entry nested past the path limits cannot be described by a manifest, only removed.
  if (entry.type === "other" || !withinPathLimits(entry.path)) return undefined;
  // Section 4.2 compares retained metadata; inherited directory setgid is tolerated.
  if (entry.type === "file" && (entry.mode & 0o7000) !== 0) return undefined;
  if (entry.type === "directory" && (entry.mode & 0o5000) !== 0) return undefined;
  const ms = entry.mtimeNs / 1_000_000n;
  const safe = entry.mtimeNs >= 0n && ms <= BigInt(Number.MAX_SAFE_INTEGER);
  if (entry.type === "file" && !safe) return undefined;
  const mtime = safe ? Number(ms) : 0;
  if (entry.type === "file")
    return {
      path: entry.path,
      type: entry.type,
      size: entry.size,
      mtime,
      mode: entry.mode & 0o777,
      sha256: entry.sha256,
    };
  if (entry.type === "directory")
    return { path: entry.path, type: entry.type, size: 0, mtime, mode: entry.mode & 0o777 };
  const link: ManifestEntry = {
    path: entry.path,
    type: entry.type,
    size: 0,
    mtime,
    mode: 0,
    link: entry.link,
  };
  return ManifestEntrySchema.safeParse(link).success ? link : undefined;
}

/** The rows, checked unless their parser has done so. */
function* checkedRows(raw: readonly InspectedEntry[]): Generator<InspectedEntry, void, undefined> {
  if (isCheckedInspection(raw)) {
    yield* raw;
    return;
  }
  const paths = new KeyedSet<string>();
  for (const entry of raw) {
    if (!validShape(entry) || paths.has(entry.path)) throw new SyncReject();
    paths.add(entry.path);
    yield entry;
  }
}

/** Requires each stale path's parent to be an entry's directory or one of `overlong`. */
async function validateStaleParents(
  entries: readonly ManifestEntry[],
  stale: readonly string[],
  overlong: readonly string[],
  pacer: WorkPacer,
): Promise<void> {
  const directories = new KeyedSet<string>();
  for (const path of overlong) {
    directories.add(path);
    await pacer.spend(path.length);
  }
  for (const { path, type } of entries) {
    if (type === "directory") directories.add(path);
    await pacer.spend(path.length);
  }
  for (const path of stale) {
    const slash = path.lastIndexOf("/");
    if (slash !== -1 && !directories.has(path.slice(0, slash))) throw new SyncReject();
    await pacer.spend(path.length);
  }
}

function isArray(value: unknown): boolean {
  return Array.isArray(value);
}

export interface ClassifiedInspection {
  /** Every entry a manifest can describe. */
  readonly entries: ManifestEntry[];
  /** The paths of all others, in the order of their UTF-8 bytes. */
  readonly stale: string[];
}

interface ConvertedRows extends ClassifiedInspection {
  // A revalidation walk descends into a directory past the path limits, unlike one whose mode
  // alone makes it stale, so entries below it are reported and removed with it.
  readonly overlong: string[];
}

async function convertRows(
  raw: readonly InspectedEntry[],
  pacer: WorkPacer,
): Promise<ConvertedRows> {
  const rows: ConvertedRows = { entries: [], stale: [], overlong: [] };
  for (const entry of checkedRows(raw)) {
    const converted = convert(entry);
    if (converted !== undefined) rows.entries.push(converted);
    else {
      rows.stale.push(entry.path);
      if (entry.type === "directory" && !withinPathLimits(entry.path))
        rows.overlong.push(entry.path);
    }
    const length = entry.path.length + (entry.type === "symlink" ? entry.link.length : 0);
    await pacer.spend(ROW_COST_PER_CHARACTER * length);
  }
  return rows;
}

/**
 * Sorts an inspection's rows into entries and stale paths, yielding the event loop in between.
 * `pacer` ends the work early by throwing at a yield.
 */
export async function classifyInspection(
  raw: readonly InspectedEntry[],
  pacer: WorkPacer,
): Promise<ClassifiedInspection> {
  if (!isArray(raw)) throw new SyncReject();
  const { stale, overlong, ...converted } = await convertRows(raw, pacer);
  let { entries } = converted;
  // Each entry is valid by its conversion, which leaves only the tree they form.
  if (!(await isWorkspaceTreePaced(entries, pacer.spend))) {
    for (const { path, type } of entries) if (type === "symlink") stale.push(path);
    entries = entries.filter((entry) => entry.type !== "symlink");
    if (!(await isWorkspaceTreePaced(entries, pacer.spend))) throw new SyncReject();
  }
  await validateStaleParents(entries, stale, overlong, pacer);
  return { entries: inspections.mark(entries), stale: await inByteOrder(stale, pacer) };
}
