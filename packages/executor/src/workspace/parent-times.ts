import type { ManifestEntry } from "@cell/contract";

import { KeyedMap } from "@cell/contract/untrusted";

import type { ArchiveEntry } from "./sync-types.js";
import type { WorkPacer } from "./work-pacer.js";

import { inByteOrder } from "./path-order.js";
import { entriesByPath } from "./plan.js";

function parentOf(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? undefined : path.slice(0, slash);
}

export function paxTime(milliseconds: number): string {
  return `${String(Math.trunc(milliseconds / 1000))}.${String(milliseconds % 1000).padStart(3, "0")}`;
}

function* changedPaths(
  installed: ReadonlyMap<string, ArchiveEntry>,
  removed: readonly string[],
): Generator<string, void, undefined> {
  yield* installed.keys();
  yield* removed;
}

/**
 * What an apply installs, in path order: the archive's entries, the files the content store
 * supplies and, as header-only directory entries, every kept directory whose listing an install or a
 * removal changes. Creating, replacing or removing a name moves its directory's mtime on disk,
 * and nothing else in the batch would set it back to the planned value, so a retained tree
 * would drift from its manifest and the next lease to adopt it would resend the directory.
 * The added entries carry no data: they only make the applier finish the directory with its
 * planned mode and mtime. Archive and supplied entries are validated, and each in path order,
 * before this runs. The event loop is yielded between entries.
 */
export async function installOrder(
  manifest: readonly ManifestEntry[],
  archived: readonly ArchiveEntry[],
  supplied: readonly ArchiveEntry[],
  removed: readonly string[],
  pacer: WorkPacer,
): Promise<ArchiveEntry[]> {
  const planned = await entriesByPath(manifest, pacer);
  const installed = new KeyedMap<string, ArchiveEntry>();
  for (const entry of [...archived, ...supplied]) {
    installed.set(entry.path, entry);
    await pacer.spend(0);
  }
  const parents = new KeyedMap<string, ArchiveEntry>();
  for (const path of changedPaths(installed, removed)) {
    await pacer.spend(0);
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
  if (parents.size === 0 && supplied.length === 0) return [...archived];
  for (const [path, entry] of parents) {
    installed.set(path, entry);
    await pacer.spend(0);
  }
  const ordered: ArchiveEntry[] = [];
  for (const path of await inByteOrder(installed.keys(), pacer)) {
    const entry = installed.get(path);
    if (entry !== undefined) ordered.push(entry);
    await pacer.spend(0);
  }
  return ordered;
}
