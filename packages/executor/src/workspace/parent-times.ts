import type { ManifestEntry } from "@cell/contract";

import type { ArchiveEntry } from "./sync-types.js";

function parentOf(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? undefined : path.slice(0, slash);
}

export function paxTime(milliseconds: number): string {
  return `${String(Math.trunc(milliseconds / 1000))}.${String(milliseconds % 1000).padStart(3, "0")}`;
}

function byteOrder(left: ArchiveEntry, right: ArchiveEntry): number {
  return Buffer.compare(Buffer.from(left.path), Buffer.from(right.path));
}

/**
 * Adds, as header-only directory entries, every kept directory whose listing an install or a
 * removal changes. Creating, replacing or removing a name moves its directory's mtime on disk,
 * and nothing else in the batch would set it back to the planned value, so a retained tree
 * would drift from its manifest and the next lease to adopt it would resend the directory.
 * The added entries carry no data: they only make the applier finish the directory with its
 * planned mode and mtime. The archive is validated before this runs and is never extended.
 */
export function withChangedParents(
  manifest: readonly ManifestEntry[],
  entries: readonly ArchiveEntry[],
  removed: readonly string[],
): ArchiveEntry[] {
  const planned = new Map(manifest.map((entry) => [entry.path, entry]));
  const installed = new Set(entries.map(({ path }) => path));
  const parents = new Map<string, ArchiveEntry>();
  for (const path of [...installed, ...removed]) {
    const parent = parentOf(path);
    if (parent === undefined || installed.has(parent) || parents.has(parent)) continue;
    const directory = planned.get(parent);
    if (directory?.type !== "directory") continue;
    parents.set(parent, {
      path: parent,
      type: "directory",
      size: 0,
      mtime: paxTime(directory.mtime),
      mode: directory.mode,
      data: new Uint8Array(),
      sparse: false,
    });
  }
  if (parents.size === 0) return [...entries];
  return [...entries, ...parents.values()].sort(byteOrder);
}
