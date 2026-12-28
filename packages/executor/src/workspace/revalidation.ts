import type { ManifestEntry } from "@cell/contract";

import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import type { ClassifiedInspection, InspectedEntry } from "./inspection.js";
import type {
  WorkspaceRevalidation,
  WorkspaceTaintReason,
  WorkspaceUnprovenReason,
} from "./sync-types.js";
import type { WorkPacer } from "./work-pacer.js";

import { isVisibleSegment } from "../prepare/members.js";
import { classifyInspection } from "./inspection.js";
import { refusedLink } from "./link-walk.js";
import { entriesByPath } from "./plan.js";
import { SyncReject } from "./sync-errors.js";
import { checkedInspection, isCheckedInspection, manifests } from "./validated.js";

/** One row reported by the no-follow revalidation walk of a retained workspace tree. */
export type RevalidationRow =
  | InspectedEntry
  | {
      readonly path: string;
      readonly type: "protected";
      readonly node: "directory" | "file" | "symlink" | "other";
      readonly empty: boolean;
    }
  | { readonly path: string; readonly type: "hardlink" };

type ProtectedRow = Extract<RevalidationRow, { type: "protected" }>;

function tainted(reason: WorkspaceTaintReason, path: string): WorkspaceRevalidation {
  return { verdict: "tainted", reason, path };
}

function unproven(reason: WorkspaceUnprovenReason): WorkspaceRevalidation {
  return { verdict: "unproven", reason };
}

function ordinaryRow(row: RevalidationRow): row is InspectedEntry {
  return (
    row.type === "file" ||
    row.type === "directory" ||
    row.type === "symlink" ||
    row.type === "other"
  );
}

function specialRow(rows: readonly RevalidationRow[]): WorkspaceRevalidation | undefined {
  for (const row of rows) {
    if (row.type === "other") return tainted("special-file", row.path);
    if (row.type === "hardlink") return tainted("hardlink", row.path);
  }
  return undefined;
}

function setuidRow(rows: readonly RevalidationRow[]): WorkspaceRevalidation | undefined {
  for (const row of rows) {
    if (
      (row.type === "file" && (row.mode & 0o6000) !== 0) ||
      (row.type === "directory" && (row.mode & 0o5000) !== 0)
    )
      return tainted("setuid", row.path);
  }
  return undefined;
}

async function escapingRow(
  rows: readonly RevalidationRow[],
  isProtected: (component: string) => boolean,
  pacer: WorkPacer,
): Promise<WorkspaceRevalidation | undefined> {
  const links = new KeyedMap<string, string>();
  for (const row of rows) {
    if (row.type !== "symlink") continue;
    links.set(row.path, row.link);
    await pacer.spend(0);
  }
  const path = await refusedLink(links, isProtected, pacer);
  return path === undefined ? undefined : tainted("escaping-symlink", path);
}

function validManagedView(view: string): boolean {
  return view.split("/").every(isVisibleSegment);
}

function allowedProtected(row: ProtectedRow, mountpoints: ReadonlySet<string>): boolean {
  return row.node === "directory" && row.empty && mountpoints.has(row.path);
}

function protectedRow(
  rows: readonly RevalidationRow[],
  managedViews: readonly string[],
): WorkspaceRevalidation | undefined {
  if (!managedViews.every(validManagedView)) return unproven("manifest-unreadable");
  const mountpoints = new KeyedSet([
    "node_modules",
    ...managedViews.map((v) => `${v}/node_modules`),
  ]);
  for (const row of rows) {
    if (row.type === "protected" && !allowedProtected(row, mountpoints))
      return tainted("protected-component", row.path);
  }
  return undefined;
}

function sameEntry(left: ManifestEntry, right: ManifestEntry): boolean {
  if (left.type !== right.type || left.size !== right.size || left.mode !== right.mode)
    return false;
  if (left.type === "file" && right.type === "file") return left.sha256 === right.sha256;
  if (left.type === "symlink" && right.type === "symlink") return left.link === right.link;
  return true;
}

async function manifestsEqual(
  recomputed: readonly ManifestEntry[],
  stored: readonly ManifestEntry[],
  pacer: WorkPacer,
): Promise<boolean> {
  if (recomputed.length !== stored.length) return false;
  const byPath = await entriesByPath(stored, pacer);
  for (const entry of recomputed) {
    const other = byPath.get(entry.path);
    if (other === undefined || !sameEntry(entry, other)) return false;
    await pacer.spend(0);
  }
  return true;
}

async function classified(
  rows: readonly RevalidationRow[],
  pacer: WorkPacer,
): Promise<ClassifiedInspection | undefined> {
  const ordinary = rows.filter(ordinaryRow);
  try {
    return await classifyInspection(
      isCheckedInspection(rows) ? checkedInspection(ordinary) : ordinary,
      pacer,
    );
  } catch (error) {
    if (error instanceof SyncReject) return undefined;
    throw error;
  }
}

/**
 * The pure verdict lattice for a retained workspace tree. `rows` come from the
 * no-follow helper process; `manifest` is the stored manifest (untrusted input,
 * parsed here); `managedViews` names the member directories whose node_modules
 * mount point is managed. `isProtected` is injected so the accepted-name list
 * stays owned by the backends' protectedComponent. Rules run in order: special
 * files and hardlinks, setuid bits, escaping symlinks, then protected rows, and
 * only then is the stored manifest parsed (unreadable is unproven, even with
 * stale entries) and compared with the recomputed one. The event loop is yielded
 * during the longer steps, and `pacer` ends the work early by throwing at a yield.
 */
export async function revalidateWorkspaceTree(
  rows: readonly RevalidationRow[],
  manifest: unknown,
  managedViews: readonly string[],
  isProtected: (component: string) => boolean,
  pacer: WorkPacer,
): Promise<WorkspaceRevalidation> {
  const taint =
    specialRow(rows) ??
    setuidRow(rows) ??
    (await escapingRow(rows, isProtected, pacer)) ??
    protectedRow(rows, managedViews);
  if (taint !== undefined) return taint;
  const tree = await classified(rows, pacer);
  if (tree === undefined) return unproven("inspector-failed");
  // A tree without a readable manifest proves nothing, whatever else it holds:
  // the stored manifest is checked before any stale entry can make it drift.
  const stored = await manifests.parse(manifest, pacer);
  if (stored === undefined) return unproven("manifest-unreadable");
  // Stale paths travel with the verdict so the adopter's first sync removes them.
  if (tree.stale.length > 0) return { verdict: "drift", manifest: tree.entries, stale: tree.stale };
  return (await manifestsEqual(tree.entries, stored, pacer))
    ? { verdict: "clean", manifest: tree.entries }
    : { verdict: "drift", manifest: tree.entries };
}
