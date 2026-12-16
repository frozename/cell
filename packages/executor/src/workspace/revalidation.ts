import { type ManifestEntry, SyncPlanRequestSchema } from "@cell/contract";

import type { InspectedEntry } from "./inspection.js";
import type {
  WorkspaceRevalidation,
  WorkspaceTaintReason,
  WorkspaceUnprovenReason,
} from "./sync-types.js";

import { isVisibleSegment } from "../prepare/members.js";
import { classifyInspection } from "./inspection.js";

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

// Bounded like the kernel's own symlink limit: a chain this long, or a loop, taints.
const MAX_LINK_HOPS = 40;

type LinkWalk = {
  readonly links: ReadonlyMap<string, string>;
  readonly isProtected: (component: string) => boolean;
  hops: number;
};

/** Apply one link component to `resolved` in place; false when the walk must taint. */
function stepLink(resolved: string[], part: string, walk: LinkWalk): boolean {
  if (part === "" || part === ".") return true;
  if (part === "..") return resolved.pop() !== undefined;
  if (walk.isProtected(part)) return false;
  resolved.push(part);
  const at = resolved.join("/");
  const next = walk.links.get(at);
  if (next === undefined) return true;
  walk.hops += 1;
  if (walk.hops > MAX_LINK_HOPS) return false;
  const target = resolveLink(at, next, walk);
  if (target === undefined) return false;
  resolved.splice(0, resolved.length, ...target);
  return true;
}

/**
 * Resolve `link`, read at `path`, against the tree's own symlinks; undefined
 * when it leaves the root, crosses a protected component or does not settle
 * within MAX_LINK_HOPS. The helper never resolves a link on disk, so this walk
 * uses only the reported rows: a chain such as `d -> .` and `e -> d/..` is
 * followed through `d` exactly as the kernel would.
 */
function resolveLink(path: string, link: string, walk: LinkWalk): string[] | undefined {
  if (link === "" || link.startsWith("/")) return undefined;
  const resolved = path.split("/").slice(0, -1);
  for (const part of link.split("/")) if (!stepLink(resolved, part, walk)) return undefined;
  return resolved;
}

function escapingRow(
  rows: readonly RevalidationRow[],
  isProtected: (component: string) => boolean,
): WorkspaceRevalidation | undefined {
  const links = new Map<string, string>();
  for (const row of rows) if (row.type === "symlink") links.set(row.path, row.link);
  for (const [path, link] of links) {
    if (resolveLink(path, link, { links, isProtected, hops: 0 }) === undefined)
      return tainted("escaping-symlink", path);
  }
  return undefined;
}

function validManagedView(view: string): boolean {
  return view.split("/").every(isVisibleSegment);
}

function allowedProtected(row: ProtectedRow, managedViews: readonly string[]): boolean {
  return (
    row.node === "directory" &&
    row.empty &&
    (row.path === "node_modules" ||
      managedViews.some((view) => row.path === `${view}/node_modules`))
  );
}

function protectedRow(
  rows: readonly RevalidationRow[],
  managedViews: readonly string[],
): WorkspaceRevalidation | undefined {
  if (!managedViews.every(validManagedView)) return unproven("manifest-unreadable");
  for (const row of rows) {
    if (row.type === "protected" && !allowedProtected(row, managedViews))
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

function manifestsEqual(
  recomputed: readonly ManifestEntry[],
  stored: readonly ManifestEntry[],
): boolean {
  if (recomputed.length !== stored.length) return false;
  const byPath = new Map(stored.map((entry) => [entry.path, entry]));
  return recomputed.every((entry) => {
    const other = byPath.get(entry.path);
    return other !== undefined && sameEntry(entry, other);
  });
}

/**
 * The pure verdict lattice for a retained workspace tree. `rows` come from the
 * no-follow helper process; `manifest` is the stored manifest (untrusted input,
 * parsed here); `managedViews` names the member directories whose node_modules
 * mount point is managed. `isProtected` is injected so the accepted-name list
 * stays owned by the backends' protectedComponent. Rules run in order: special
 * files and hardlinks, setuid bits, escaping symlinks, then protected rows, and
 * only then is the stored manifest parsed (unreadable is unproven, even with
 * stale entries) and compared with the recomputed one.
 */
export function revalidateWorkspaceTree(
  rows: readonly RevalidationRow[],
  manifest: unknown,
  managedViews: readonly string[],
  isProtected: (component: string) => boolean,
): WorkspaceRevalidation {
  const taint =
    specialRow(rows) ??
    setuidRow(rows) ??
    escapingRow(rows, isProtected) ??
    protectedRow(rows, managedViews);
  if (taint !== undefined) return taint;
  let classified: ReturnType<typeof classifyInspection>;
  try {
    classified = classifyInspection(rows.filter(ordinaryRow));
  } catch {
    return unproven("inspector-failed");
  }
  // A tree without a readable manifest proves nothing, whatever else it holds:
  // the stored manifest is checked before any stale entry can make it drift.
  const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest });
  if (!parsed.success) return unproven("manifest-unreadable");
  // Stale paths travel with the verdict so the adopter's first sync removes them.
  if (classified.stale.length > 0)
    return { verdict: "drift", manifest: classified.entries, stale: classified.stale };
  return manifestsEqual(classified.entries, parsed.data.manifest)
    ? { verdict: "clean", manifest: classified.entries }
    : { verdict: "drift", manifest: classified.entries };
}
