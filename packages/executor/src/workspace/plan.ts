import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import type { WorkPacer } from "./work-pacer.js";

import { inByteOrder } from "./path-order.js";
import { SyncReject } from "./sync-errors.js";
import { planResponses } from "./validated.js";

function sameEntry(left: ManifestEntry, right: ManifestEntry): boolean {
  if (left.type !== right.type || left.size !== right.size || left.mtime !== right.mtime) {
    return false;
  }
  if (left.type === "symlink" && right.type === "symlink") {
    return left.link === right.link;
  }
  if (left.mode !== right.mode) {
    return false;
  }
  return left.type !== "file" || (right.type === "file" && left.sha256 === right.sha256);
}

export async function entriesByPath(
  entries: readonly ManifestEntry[],
  pacer: WorkPacer,
): Promise<ReadonlyMap<string, ManifestEntry>> {
  const byPath = new KeyedMap<string, ManifestEntry>();
  for (const entry of entries) {
    byPath.set(entry.path, entry);
    await pacer.spend(0);
  }
  return byPath;
}

function isProtected(path: string): boolean {
  return path.split("/").some((part) => [".git", "node_modules"].includes(part.toLowerCase()));
}

/**
 * The entries to transfer and to remove, each list in the order of its paths' UTF-8 bytes. The
 * caller must not change the inputs before the promise settles; `pacer` ends the work early by
 * throwing at a yield.
 */
export async function calculatePlan(
  current: readonly ManifestEntry[],
  desired: readonly ManifestEntry[],
  planId: string,
  pacer: WorkPacer,
  stale: readonly string[] = [],
): Promise<SyncPlanResponse> {
  const old = await entriesByPath(current, pacer);
  const next = await entriesByPath(desired, pacer);
  const need: string[] = [];
  for (const entry of desired) {
    const previous = old.get(entry.path);
    if (previous === undefined || !sameEntry(previous, entry)) need.push(entry.path);
    await pacer.spend(0);
  }
  const remove = new KeyedSet<string>();
  for (const { path, type } of current) {
    if (next.get(path)?.type !== type) remove.add(path);
    await pacer.spend(0);
  }
  for (const path of stale) {
    if (!isProtected(path)) remove.add(path);
    await pacer.spend(path.length);
  }
  const response = await planResponses.parse(
    {
      planId,
      need: await inByteOrder(need, pacer),
      remove: await inByteOrder(remove, pacer),
    },
    pacer,
  );
  if (response === undefined) throw new SyncReject();
  return response;
}
