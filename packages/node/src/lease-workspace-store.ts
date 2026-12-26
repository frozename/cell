import type { ManifestEntry } from "@cell/contract";
import type { Database } from "bun:sqlite";

import { type IsolationBackend, SyncLeaseInvalid } from "@cell/executor";

import {
  type ExpiryReason,
  isPositiveInteger,
  type LeaseEvent,
  parseLease,
  type StoredLease,
} from "./lease-schema.js";
import { LIVE_WORKSPACE_LEASE } from "./lease-store-sql.js";
import { positive, type Transitions } from "./lease-store-types.js";
import { immediate } from "./lease-transactions.js";
import { parseWorkspace, type WorkspaceRecord, type WorkspaceState } from "./workspace-state.js";

type Mutate = <T extends object>(
  client: string | null,
  operation: (now: number, events: LeaseEvent[]) => T,
) => T & Transitions;

type ExpireLease = (id: string, now: number, reason: ExpiryReason, events: LeaseEvent[]) => void;

type RecoveryBackend = Pick<IsolationBackend, "createLease" | "hasUnfinishedWorkspacePublish">;
export type ResolveBackend = (lease: StoredLease) => RecoveryBackend | undefined;
type PublishProbeFailure =
  "workspace_unrecoverable" | "workspace_publish_pending" | "workspace_marker_check_failed";

async function probeWorkspacePublish(
  lease: StoredLease,
  resolveBackend: ResolveBackend,
): Promise<PublishProbeFailure | null> {
  try {
    const backend = resolveBackend(lease);
    if (
      backend === undefined ||
      (backend.createLease !== undefined && backend.hasUnfinishedWorkspacePublish === undefined)
    ) {
      return "workspace_unrecoverable";
    }
    return (await backend.hasUnfinishedWorkspacePublish?.(lease.id)) === true
      ? "workspace_publish_pending"
      : null;
  } catch {
    return "workspace_marker_check_failed";
  }
}

export class LeaseWorkspaceStore {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly mutate: Mutate;
  private readonly expireLease: ExpireLease;
  private workspaceRecovery: "pending" | "running" | "complete" = "pending";

  constructor(db: Database, now: () => number, mutate: Mutate, expireLease: ExpireLease) {
    this.db = db;
    this.now = now;
    this.mutate = mutate;
    this.expireLease = expireLease;
  }

  /**
   * The persisted row is authoritative for live readiness when read by begin under
   * lease-transition exclusion after authenticating and checking the lease is live.
   * WorkspaceSync's in-memory flag is a cache that may only be stricter.
   * Select no other column: SQLite holds a 0 or 1 in the record header, but a manifest or
   * a later column costs a walk over every page the manifest occupies.
   */
  isWorkspaceReady(id: string): boolean {
    if (this.workspaceRecovery !== "complete") return false;
    const row = this.db
      .query<{ ready: unknown }, [string]>(
        `SELECT w.ready FROM workspaces AS w
          JOIN leases AS l ON l.id = w.leaseId WHERE w.leaseId = ? AND l.state = 'active'`,
      )
      .get(id);
    return row?.ready === 1;
  }

  /** Validates every stored entry, so only recovery, which restores them, may call it. */
  private readWorkspace(id: string): WorkspaceRecord {
    return parseWorkspace(
      // An ended lease's retained row is only a reuse hint, never live readiness.
      this.db
        .query(
          `SELECT w.manifest, w.ready, w.generation FROM workspaces AS w
          JOIN leases AS l ON l.id = w.leaseId WHERE w.leaseId = ? AND l.state = 'active'`,
        )
        .get(id),
    );
  }

  markWorkspaceUnready(id: string): number {
    if (this.workspaceRecovery !== "complete") throw new SyncLeaseInvalid();
    const { marked, generation } = immediate(this.db, () => {
      const previous = this.db
        .query<{ generation: number }, [string]>(
          "SELECT generation FROM workspaces WHERE leaseId = ?",
        )
        .get(id);
      const generation = (previous?.generation ?? 0) + 1;
      positive(generation, "Workspace generation");
      const marked = this.db
        .query(
          `INSERT INTO workspaces (leaseId, manifest, ready, generation)
          SELECT id, '[]', 0, $generation ${LIVE_WORKSPACE_LEASE}
          ON CONFLICT (leaseId) DO UPDATE SET ready = 0, generation = excluded.generation`,
        )
        .run({ id, now: this.now(), generation });
      return { marked, generation };
    });
    if (marked.changes !== 1) throw new SyncLeaseInvalid();
    return generation;
  }

  commitWorkspace(
    id: string,
    manifest: readonly ManifestEntry[],
    signal: AbortSignal,
    fence?: number,
  ): boolean {
    if (this.workspaceRecovery !== "complete" || !isPositiveInteger(fence)) return false;
    const snapshot = JSON.stringify(manifest);
    return immediate(this.db, () => {
      const now = this.now();
      if (signal.aborted) return false;
      return (
        this.db
          .query(
            `UPDATE workspaces SET manifest = $snapshot, ready = 1
          WHERE leaseId = $id AND ready = 0 AND generation = $fence
            AND EXISTS (SELECT 1 ${LIVE_WORKSPACE_LEASE})`,
          )
          .run({ id, now, snapshot, fence }).changes === 1
      );
    });
  }

  /**
   * Run after restart reconciliation and before serving workspace operations. A pending
   * publish or other unprovable state ends the lease. A missing row also ends a
   * terminal or scratch lease that has not imported through git-in yet.
   */
  async recoverWorkspaces(
    resolveBackend: ResolveBackend,
  ): Promise<ReadonlyMap<string, WorkspaceState>> {
    if (this.workspaceRecovery === "running") throw new Error("Workspace recovery already running");
    this.workspaceRecovery = "running";
    try {
      const restored = this.restoreWorkspaces(await this.probeWorkspaces(resolveBackend));
      this.workspaceRecovery = "complete";
      return restored;
    } catch (error) {
      this.workspaceRecovery = "pending";
      throw error;
    }
  }

  private async probeWorkspaces(
    resolveBackend: ResolveBackend,
  ): Promise<Map<string, PublishProbeFailure | null>> {
    const candidates = this.db
      .query("SELECT * FROM leases WHERE state = 'active'")
      .all()
      .map(parseLease);
    const checked = new Map<string, PublishProbeFailure | null>();
    for (const lease of candidates) {
      checked.set(lease.id, await probeWorkspacePublish(lease, resolveBackend));
    }
    return checked;
  }

  private restoreWorkspaces(
    checked: ReadonlyMap<string, PublishProbeFailure | null>,
  ): ReadonlyMap<string, WorkspaceState> {
    return this.mutate(null, (now, events) => {
      const restored = new Map<string, WorkspaceState>();
      const active = this.db.query("SELECT id FROM leases WHERE id = ? AND state = 'active'");
      for (const [id, failure] of checked) {
        if (active.get(id) === null) continue;
        const workspace =
          failure === null ? this.readWorkspace(id) : { ready: false as const, reason: failure };
        if (workspace.ready) {
          restored.set(id, workspace);
        } else {
          this.expireLease(id, now, workspace.reason, events);
        }
      }
      return { restored };
    }).restored;
  }
}
