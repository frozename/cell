import type { GcResponse } from "@cell/contract";
import type { IsolationBackend, WorkspaceTreeUsage } from "@cell/executor";

import type { LeaseEvent, StoredLease } from "./lease-schema.js";
import type { GcScope, WorkspaceGcStore } from "./workspace-gc-store.js";
import type { WorkspaceReuseStore } from "./workspace-reuse-store.js";

import { isCount } from "./admission-gates.js";

export type GcBackend = Pick<
  IsolationBackend,
  | "measureWorkspaceTree"
  | "removeWorkspaceTree"
  | "measureQuarantinedTree"
  | "removeQuarantinedTree"
  | "sweepWorkspaceStage"
  | "proveWorkspaceReclaim"
  | "reclaimUnusedWorkspace"
>;
export type WorkspaceGcDiagnostic =
  | { readonly kind: "legacy-units-unproven" }
  | {
      readonly kind:
        | "measurement-failed"
        | "removal-failed"
        | "quarantine-purge-failed"
        | "quarantine-purge-stuck"
        | "move-reservation-stuck";
      readonly leaseId: string;
    };
export type Observers = {
  /** Report retryable failures and migration fences without changing the GC reply. */
  readonly onDiagnostic?: (diagnostic: WorkspaceGcDiagnostic) => void;
  /** Observe the committed reap event. Replay missed events from the durable outbox. */
  readonly onEvent?: (event: LeaseEvent) => void;
};
export type Collection = Observers & {
  readonly store: WorkspaceGcStore;
  readonly reuse: WorkspaceReuseStore;
  readonly scope: GcScope;
  readonly signal: AbortSignal;
  /** Write artifact proof rows for lifecycle retention; retention alone reads them. */
  readonly reclaimProofs: boolean;
  /** Resolve only the backend that owns this lease's original storage, not a fallback root. */
  readonly resolveBackend: (lease: StoredLease) => GcBackend | undefined;
};

export function canAdd(total: GcResponse, usage: WorkspaceTreeUsage): boolean {
  return isCount(total.bytes + usage.bytes) && isCount(total.inodes + usage.inodes);
}

export function credit(total: GcResponse, usage: WorkspaceTreeUsage): GcResponse {
  return {
    removed: total.removed + 1,
    bytes: total.bytes + usage.bytes,
    inodes: total.inodes + usage.inodes,
  };
}

export function add(total: GcResponse, usage: WorkspaceTreeUsage | undefined): GcResponse {
  return usage === undefined ? total : credit(total, usage);
}

/** The receipt of a tree removed unmeasured. A measured tree counts at least its own directory. */
const UNMEASURED: WorkspaceTreeUsage = { bytes: 0, inodes: 0 };

/**
 * Measure an ended lease's tree before its removal. The attempt that spends the row's backoff
 * yields the zero receipt instead of failing, so a tree no walk can size is still removed and
 * credits nothing; undefined is a failure the caller counts against that backoff. Only the
 * receipt's own eligibility recheck, under the write lock, permits the removal.
 */
export async function measureForRemoval(
  store: WorkspaceGcStore,
  id: string,
  measure: () => Promise<WorkspaceTreeUsage | undefined>,
  failed: () => void,
): Promise<{ usage: WorkspaceTreeUsage | undefined } | undefined> {
  const measured = await measureClaim(measure, failed);
  return measured ?? (store.lastPurgeAttempt(id) ? { usage: UNMEASURED } : undefined);
}

export async function measureClaim(
  measure: () => Promise<WorkspaceTreeUsage | undefined>,
  failed: () => void,
): Promise<{ usage: WorkspaceTreeUsage | undefined } | undefined> {
  try {
    const usage = await measure();
    if (usage !== undefined && (!isCount(usage.bytes) || !isCount(usage.inodes)))
      throw new Error("Invalid workspace GC measurement");
    return { usage };
  } catch {
    failed();
    // An unreachable or unmeasurable tree is not evidence of absence.
    return undefined;
  }
}
