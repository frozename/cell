import type { WorkspacePublisher } from "@cell/executor";

import { type ManifestEntry, SyncPlanRequestSchema } from "@cell/contract";

import type { LeaseStore } from "./lease-store.js";

import { isPositiveInteger } from "./lease-schema.js";

export type WorkspaceState = {
  readonly manifest: readonly ManifestEntry[];
  readonly ready: boolean;
};

function readyManifest(row: unknown): ManifestEntry[] | undefined {
  if (
    typeof row !== "object" ||
    row === null ||
    !("ready" in row) ||
    row.ready !== 1 ||
    !("generation" in row) ||
    !isPositiveInteger(row.generation) ||
    !("manifest" in row) ||
    typeof row.manifest !== "string"
  ) {
    return undefined;
  }
  try {
    const manifest: unknown = JSON.parse(row.manifest);
    const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest });
    return parsed.success ? parsed.data.manifest : undefined;
  } catch {
    return undefined;
  }
}

export function parseWorkspace(row: unknown): WorkspaceState {
  const manifest = readyManifest(row);
  return manifest === undefined ? { manifest: [], ready: false } : { manifest, ready: true };
}

export function createWorkspacePublisher(store: LeaseStore): WorkspacePublisher {
  return (entries, lease, _leaseState, signal) => {
    const { manifest } = SyncPlanRequestSchema.shape.args.parse({ manifest: entries });
    // The lease table is authoritative, even if an in-memory view is stale.
    return Promise.resolve({ commit: () => store.commitWorkspace(lease, manifest, signal) });
  };
}
