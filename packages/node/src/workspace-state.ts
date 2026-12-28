import { type ManifestEntry, SyncPlanRequestSchema } from "@cell/contract";
import { parseManifest, SyncReject, WorkPacer, type WorkspacePublisher } from "@cell/executor";

import type { LeaseStore } from "./lease-store.js";

import { isPositiveInteger } from "./lease-schema.js";

export type WorkspaceState = {
  readonly manifest: readonly ManifestEntry[];
  readonly ready: boolean;
};

type WorkspaceRowFailure = "workspace_row_missing" | "workspace_row_corrupt" | "workspace_unready";
export type WorkspaceRecord =
  | { readonly ready: true; readonly manifest: readonly ManifestEntry[] }
  | { readonly ready: false; readonly reason: WorkspaceRowFailure };

function isWorkspaceRow(
  row: unknown,
): row is { ready: 0 | 1; generation: number; manifest: string } {
  return (
    typeof row === "object" &&
    row !== null &&
    "ready" in row &&
    (row.ready === 0 || row.ready === 1) &&
    "generation" in row &&
    (isPositiveInteger(row.generation) || (row.generation === 0 && row.ready === 0)) &&
    "manifest" in row &&
    typeof row.manifest === "string"
  );
}

export function parseWorkspace(row: unknown): WorkspaceRecord {
  if (row === null) return { ready: false, reason: "workspace_row_missing" };
  if (!isWorkspaceRow(row)) return { ready: false, reason: "workspace_row_corrupt" };
  try {
    const manifest: unknown = JSON.parse(row.manifest);
    const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest });
    if (parsed.success) {
      return row.ready === 1
        ? { ready: true, manifest: parsed.data.manifest }
        : { ready: false, reason: "workspace_unready" };
    }
  } catch {
    return { ready: false, reason: "workspace_row_corrupt" };
  }
  return { ready: false, reason: "workspace_row_corrupt" };
}

export function createWorkspacePublisher(store: LeaseStore): WorkspacePublisher {
  const stage: WorkspacePublisher = async (entries, lease, _leaseState, signal, fence) => {
    // The manifest an apply publishes was validated for its plan and is not validated again.
    const pacer = new WorkPacer(() => {
      signal.throwIfAborted();
    });
    const manifest = await parseManifest(entries, pacer);
    if (manifest === undefined) throw new SyncReject();
    // The lease table is authoritative, even if an in-memory view is stale.
    return { commit: () => store.commitWorkspace(lease, manifest, signal, fence) };
  };
  return Object.assign(stage, {
    markUnready: (lease: string) => store.markWorkspaceUnready(lease),
  });
}
