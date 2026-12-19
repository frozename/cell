import {
  isKindPreemptibility,
  type ManifestEntry,
  type NodeSandboxRefusal,
  type SandboxExecClaimsV1,
} from "@cell/contract";
import { Database } from "bun:sqlite";

import type { WorkspaceState } from "./workspace-state.js";

import { SqliteDependencyCacheStore } from "./dependency-cache-store.js";
import { LeaseActivityStore } from "./lease-activity.js";
import { INSERT_LEASE_EVENT } from "./lease-events-sql.js";
import {
  type ExpiryReason,
  hasLeaseSchema,
  isInteger,
  isText,
  type LeaseEvent,
  migrate,
  parseEvent,
  parseLease,
  type StoredLease,
} from "./lease-schema.js";
import {
  activeLeaseCount,
  activePoolUsage,
  eventTail,
  lookupLease,
  pendingCleanup,
  readEvents,
  resolveCursor,
  unconfirmedUnitIds,
} from "./lease-store-reader.js";
import {
  ACQUIRE,
  BIND_EXEC_VERBS,
  END_LEASE,
  END_WORKSPACE,
  EXPIRE_LEASES,
  OCCUPYING_LEASE,
  POOL_REFUSAL,
  RETAIN_VIEWS,
  RETIRE_SLOT,
  UNCONFIRMED_LEASES,
} from "./lease-store-sql.js";
import {
  type AcquireLeaseInput,
  type Acquisition,
  type Changed,
  type LeaseResults,
  optionalLease,
  type PoolLimits,
  type PoolRefusal,
  positive,
  type Preemption,
  type Renewal,
  type StoppedUnit,
  type Transitions,
  validateGrant,
} from "./lease-store-types.js";
import { immediate, retryBusy } from "./lease-transactions.js";
import { LeaseWorkspaceStore, type ResolveBackend } from "./lease-workspace-store.js";
import { WorkspaceGcStore } from "./workspace-gc-store.js";
import { WorkspaceReuseStore } from "./workspace-reuse-store.js";

export type { AcquireLeaseInput, PoolLimits, PoolRefusal } from "./lease-store-types.js";

export class LeaseStore {
  readonly activity: LeaseActivityStore;
  readonly workspaceGc: WorkspaceGcStore;
  readonly dependencyCache: SqliteDependencyCacheStore;
  private readonly db: Database;
  private readonly clock: () => number;
  private readonly workspaces: LeaseWorkspaceStore;
  private readonly onEvent: ((event: LeaseEvent) => void) | undefined;

  /** Backend listing is optional until the node reconciler sweep supplies live lease IDs. */
  constructor(
    path: string,
    clock: () => number,
    liveLeaseIds?: () => ReadonlySet<string>,
    onEvent?: (event: LeaseEvent) => void,
  ) {
    this.clock = clock;
    this.onEvent = onEvent;
    this.db = new Database(path, { create: true, strict: true });
    this.workspaceGc = new WorkspaceGcStore(this.db, () => this.now());
    this.dependencyCache = new SqliteDependencyCacheStore(this.db);
    this.workspaces = new LeaseWorkspaceStore(
      this.db,
      () => this.now(),
      this.mutate.bind(this),
      (id, now, reason, events) => {
        const lease = this.end(id, null, "expired", now, reason);
        if (lease !== null) events.push(this.emit(lease, "expire", now, lease.reason));
      },
    );
    this.activity = new LeaseActivityStore(
      this.db,
      this.mutate.bind(this),
      this.lookupLease.bind(this),
      this.loadWorkspace.bind(this),
    );
    try {
      this.db.run("PRAGMA busy_timeout = 100");
      this.db.run("PRAGMA foreign_keys = ON");
      migrate(this.db);
      retryBusy(() => this.db.run("PRAGMA journal_mode = WAL"));
      this.db.run("PRAGMA synchronous = FULL");
      this.restart(liveLeaseIds);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private now(): number {
    const now = this.clock();
    if (!isInteger(now)) {
      throw new Error("Lease clock must return integer epoch seconds");
    }
    return now;
  }

  private restart(lister: (() => ReadonlySet<string>) | undefined): void {
    // A grant made during discovery cannot be judged against that discovery's snapshot.
    const candidates =
      lister === undefined
        ? []
        : this.db.query("SELECT * FROM leases WHERE state = 'active'").all().map(parseLease);
    const live = lister?.();
    const missing = live === undefined ? [] : candidates.filter(({ id }) => !live.has(id));
    const events = immediate(this.db, () => {
      const now = this.now();
      if (live === undefined) {
        this.db.run("UPDATE leases SET busy = 0 WHERE state = 'active' AND busy > 0");
      } else {
        for (const { id } of candidates) {
          this.db.run("UPDATE leases SET busy = 0 WHERE id = ? AND state = 'active'", [id]);
        }
      }
      const { transitions } = this.expire(now, null);
      for (const { id } of missing) {
        const event = this.endMissingUnit(id, now);
        if (event !== undefined) transitions.push(event);
      }
      return transitions;
    });
    this.publish(events);
  }

  private publish(events: readonly LeaseEvent[]): void {
    for (const event of events) this.onEvent?.(event);
  }

  private emit(
    lease: StoredLease,
    kind: Exclude<LeaseEvent["kind"], "refuse">,
    now: number,
    reason: string | null = null,
  ): LeaseEvent {
    return parseEvent(
      this.db
        .query(INSERT_LEASE_EVENT)
        .get(
          lease.id,
          lease.client,
          kind,
          reason,
          now,
          kind === "acquire" || kind === "renew" ? lease.expiresAtS : null,
        ),
    );
  }

  recordRefusal(client: string, reason: NodeSandboxRefusal): LeaseEvent {
    const event = immediate(this.db, () =>
      parseEvent(
        this.db.query(INSERT_LEASE_EVENT).get(null, client, "refuse", reason, this.now(), null),
      ),
    );
    this.publish([event]);
    return event;
  }

  private end(
    id: string,
    client: string | null,
    state: Exclude<StoredLease["state"], "active">,
    now: number,
    reason: ExpiryReason | null = null,
  ): StoredLease | null {
    const lease = optionalLease(this.db.query(END_LEASE).get({ id, client, state, reason, now }));
    if (lease !== null) this.deleteWorkspace(id);
    return lease;
  }

  private deleteWorkspace(id: string): void {
    // The retained tree belongs to workspace GC; only its ready manifest may stay.
    this.db.query(END_WORKSPACE).run({ id });
    this.db.query(RETAIN_VIEWS).run({ id });
    this.db.run("DELETE FROM dependency_views WHERE leaseId = ?", [id]);
  }

  private endMissingUnit(id: string, now: number): LeaseEvent | undefined {
    const lease = this.end(id, null, "expired", now, "unit_missing");
    return lease === null ? undefined : this.emit(lease, "expire", now, lease.reason);
  }

  private expire(now: number, client: string | null): LeaseResults {
    const leases = this.db.query(EXPIRE_LEASES).all({ now, client }).map(parseLease);
    return {
      leases,
      transitions: leases.map((lease) => {
        this.deleteWorkspace(lease.id);
        return this.emit(lease, "expire", now, lease.reason);
      }),
    };
  }

  private mutate<T extends object>(
    client: string | null,
    operation: (now: number, events: LeaseEvent[]) => T,
  ): T & Transitions {
    const result = immediate(this.db, () => {
      const now = this.now();
      const { transitions } = this.expire(now, client);
      return { ...operation(now, transitions), transitions };
    });
    this.publish(result.transitions);
    return result;
  }

  /**
   * Commit admission against current pool reservations under the write lock.
   * Grants are class-configured values or TTLs normalized by admission, not raw request data.
   * D15 owns host gates and client quota. A zero pool budget permits no positive grant.
   */
  acquire(
    input: AcquireLeaseInput,
    limits: PoolLimits,
    withinDeadline: () => boolean = () => true,
  ): Acquisition & Transitions {
    validateGrant(input, limits);
    return this.mutate<Acquisition>(null, (now, events) => {
      if (!isInteger(now + input.maxTtlS)) {
        throw new Error("Invalid maximum expiry in epoch seconds");
      }
      const {
        ttlS,
        admission,
        pool,
        slot,
        cpuPct,
        memGiB,
        limits: grantedResources,
        ...grant
      } = input;
      const budget = {
        pool,
        slot,
        cpuPct,
        memGiB,
        slots: limits.slots,
        totalMemGiB: limits.memGiB,
        cpuQuotaPct: limits.cpuQuotaPct,
      };
      // Taking the write lock can consume the rest of the admission window.
      if (!withinDeadline()) return { granted: false, reason: "deadline" };
      const lease = optionalLease(
        this.db.query(ACQUIRE).get({
          ...grant,
          ...budget,
          limits: JSON.stringify(grantedResources),
          now,
          expiry: now + Math.min(ttlS, input.maxTtlS),
          flavour: admission?.flavour ?? null,
          effectivePriority: admission?.effectivePriority ?? null,
          preemptible: admission === undefined ? null : Number(admission.preemptible),
        }),
      );
      if (lease !== null) {
        // Satisfy the legacy insert trigger, but commit the grant as unowned.
        // Only successful workspace creation or adoption records ownership.
        this.db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = ?", [lease.id]);
        events.push(this.emit(lease, "acquire", now));
        return { granted: true, lease };
      }
      const refusal = this.db
        .query<{ reason: PoolRefusal | null }, typeof budget>(POOL_REFUSAL)
        .get(budget);
      return { granted: false, reason: refusal?.reason ?? null };
    });
  }

  renew(
    id: string,
    client: string,
    ttlS: number,
    prepare?: (lease: StoredLease, now: number) => SandboxExecClaimsV1["verbs"],
  ): Renewal & Transitions {
    positive(ttlS, "ttlS");
    return this.mutate<Renewal>(client, (now, events) => {
      const lease = optionalLease(this.db.query("SELECT * FROM leases WHERE id = ?").get(id));
      if (lease === null) {
        return { kind: "unknown" };
      }
      if (lease.client !== client) {
        return { kind: "not-owned" };
      }
      if (lease.state !== "active") {
        return { kind: "expired" };
      }
      const cap = lease.createdAtS + lease.maxTtlS;
      const expiresAtS = Math.max(lease.expiresAtS, now + Math.min(ttlS, cap - now));
      // A failed token preparation must not leave an extended lease or a renew event.
      const verbs = prepare?.({ ...lease, expiresAtS }, now);
      this.db.run("UPDATE leases SET expiresAtS = ? WHERE id = ?", [expiresAtS, id]);
      if (verbs !== undefined && lease.grant?.execVerbs === undefined) {
        this.bindExecVerbs(id, verbs, now);
      }
      events.push(this.emit({ ...lease, expiresAtS }, "renew", now));
      return { kind: "renewed", expiresAtS };
    });
  }

  private finishLease(id: string, client: string | null, state: "released" | "preempted"): Changed {
    return this.mutate(client, (now, events) => {
      const lease = this.end(id, client, state, now);
      if (lease !== null) {
        events.push(this.emit(lease, state === "released" ? "release" : "preempt", now));
      }
      return { changed: lease !== null };
    });
  }

  release(id: string, client: string): Changed {
    return this.finishLease(id, client, "released");
  }

  preempt(id: string): Changed {
    return this.finishLease(id, null, "preempted");
  }

  /**
   * Guarded preemption for the in-process control plane: eligibility is rechecked inside the
   * same IMMEDIATE transaction that records the terminal state and its single outbox event.
   * A lease already ended by this mutate's expiry pass reports its terminal state instead.
   */
  preemptEligible(id: string): Preemption & Transitions {
    return this.mutate(null, (now, events): Preemption => {
      const lease = this.lookupLease(id);
      if (lease === null) return { outcome: "unknown", state: "unknown" };
      if (
        lease.state === "active" &&
        lease.admission?.preemptible === true &&
        isKindPreemptibility({ kind: lease.kind, preemptible: true }) &&
        lease.grant?.execVerbs !== undefined
      ) {
        const ended = this.end(id, null, "preempted", now);
        if (ended !== null) {
          events.push(this.emit(ended, "preempt", now));
          return { outcome: "preempted", state: "preempted" };
        }
      }
      return { outcome: "ineligible", state: lease.state };
    });
  }

  /** Call only after the backend proves the unit is gone, not just that cleanup was requested. */
  markCleaned(id: string): Changed {
    const result = immediate(this.db, () => this.markUnitCleaned(id, this.now()));
    this.publish(result.transitions);
    return result;
  }

  private markUnitCleaned(id: string, now: number): Changed {
    const lease = optionalLease(
      this.db
        .query(
          "UPDATE leases SET cleanupPending = 0 WHERE id = ? AND cleanupPending = 1 RETURNING *",
        )
        .get(id),
    );
    const transitions = lease === null ? [] : [this.emit(lease, "cleaned", now)];
    return { changed: lease !== null, transitions };
  }

  recordStoppedUnits(units: readonly StoppedUnit[]): void {
    if (units.length === 0) return;
    const events = immediate(this.db, () => {
      const now = this.now();
      return units.flatMap((unit) => this.recordStoppedUnit(unit, now));
    });
    this.publish(events);
  }

  private recordStoppedUnit({ id, cleaned, retire }: StoppedUnit, now: number): LeaseEvent[] {
    const events: LeaseEvent[] = [];
    if (cleaned) {
      const event = this.endMissingUnit(id, now);
      if (event !== undefined) events.push(event);
    } else {
      // Active rows cannot carry cleanupPending, and an unproven stop is not a missing unit.
      const lease = this.end(id, null, "released", now);
      if (lease !== null) events.push(this.emit(lease, "release", now));
    }
    if (retire !== undefined) {
      const lease = this.lookupLease(id);
      if (lease !== null)
        events.push(...this.recordRetirement(lease.pool, lease.slot, retire, now).transitions);
    }
    if (cleaned) events.push(...this.markUnitCleaned(id, now).transitions);
    return events;
  }

  retireSlot(pool: string, slot: string, reason: string): Changed {
    for (const [name, value] of Object.entries({ pool, slot, reason })) {
      if (!isText(value)) {
        throw new Error(`Invalid retirement ${name}`);
      }
    }
    const result = immediate(this.db, () => this.recordRetirement(pool, slot, reason, this.now()));
    this.publish(result.transitions);
    return result;
  }

  private recordRetirement(pool: string, slot: string, reason: string, now: number): Changed {
    const { changes } = this.db.query(RETIRE_SLOT).run(pool, slot, reason, now);
    const transitions: LeaseEvent[] = [];
    if (changes === 1) {
      const lease = optionalLease(this.db.query(OCCUPYING_LEASE).get(pool, slot));
      if (lease !== null) {
        transitions.push(this.emit(lease, "retire", now, reason));
      }
    }
    return { changed: changes === 1, transitions };
  }

  expireDue(): LeaseResults {
    const result = immediate(this.db, () => this.expire(this.now(), null));
    this.publish(result.transitions);
    return result;
  }

  sweepDue(unconfirmedGraceS: number): Transitions {
    return this.mutate(null, (now, events) => {
      const candidates = this.db
        .query<{ id: string }, [number]>(UNCONFIRMED_LEASES)
        .all(now - unconfirmedGraceS);
      for (const { id } of candidates) {
        const lease = this.end(id, null, "released", now);
        if (lease !== null) events.push(this.emit(lease, "release", now));
      }
      return {};
    });
  }

  activePoolUsage(pool: string): { slots: number; memGiB: number; cpuPct: number } {
    return activePoolUsage(this.db, pool, this.now());
  }

  activeLeaseCount(client: string): number {
    return activeLeaseCount(this.db, client, this.now());
  }

  list(client: string): LeaseResults {
    return this.mutate(client, () => ({
      leases: this.db
        .query("SELECT * FROM leases WHERE client = ? ORDER BY id")
        .all(client)
        .map(parseLease),
    }));
  }

  probeState(): boolean {
    this.db.run("BEGIN IMMEDIATE");
    let usable = false;
    try {
      if (hasLeaseSchema(this.db)) {
        // Exercise the journal write without publishing an event or advancing its sequence.
        this.db.query(INSERT_LEASE_EVENT).get(null, "health", "refuse", "Draining", 0, null);
        usable = true;
      }
    } finally {
      this.rollbackProbe();
    }
    return usable;
  }

  private rollbackProbe(): void {
    if (!this.db.inTransaction) return;
    try {
      this.db.run("ROLLBACK");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  lookupLease(id: string): StoredLease | null {
    return lookupLease(this.db, id);
  }

  unconfirmedUnitIds(): string[] {
    return unconfirmedUnitIds(this.db);
  }

  pendingCleanup(): StoredLease[] {
    return pendingCleanup(this.db);
  }

  bindExecVerbs(id: string, verbs: SandboxExecClaimsV1["verbs"], now = this.now()): void {
    const bound = this.db
      .query<never, { now: number; id: string; verbs: string }>(BIND_EXEC_VERBS)
      .run({ now, id, verbs: JSON.stringify(verbs) });
    if (bound.changes !== 1) throw new Error("Cannot bind an exec grant to this lease");
  }

  eventTail(): number {
    return eventTail(this.db);
  }

  resolveCursor(client: string, cursor: string): number | undefined {
    return resolveCursor(this.db, client, cursor);
  }

  /** Internal outbox paging includes bookkeeping events and must not be exposed as-is. */
  readEvents(client: string, afterId: number, limit: number): LeaseEvent[] {
    return readEvents(this.db, client, afterId, limit);
  }

  beginActivity(id: string, client: string): Changed {
    return this.mutate(client, () => ({
      changed:
        this.db.run(
          `
        UPDATE leases SET busy = busy + 1 WHERE id = ? AND client = ? AND state = 'active'
      `,
          [id, client],
        ).changes === 1,
    }));
  }

  finishActivity(id: string, client: string, success: boolean): Changed {
    const { changed, transitions } = this.activity.release(id, client, success, false);
    return { changed, transitions };
  }

  /**
   * The persisted row is authoritative for live readiness when read by begin under
   * lease-transition exclusion after authenticating and checking the lease is live.
   * WorkspaceSync's in-memory flag is a cache that may only be stricter.
   */
  loadWorkspace(id: string): WorkspaceState {
    return this.workspaces.loadWorkspace(id);
  }

  markWorkspaceUnready(id: string): number {
    return this.workspaces.markWorkspaceUnready(id);
  }

  commitWorkspace(
    id: string,
    manifest: readonly ManifestEntry[],
    signal: AbortSignal,
    fence?: number,
  ): boolean {
    return this.workspaces.commitWorkspace(id, manifest, signal, fence);
  }

  /**
   * Run after restart reconciliation and before serving workspace operations. A pending
   * publish or other unprovable state ends the lease. Production v1 is check/build
   * only: a missing row also ends terminal, scratch and git-in leases that never sync.
   * Revisit the missing-row policy when git-in or ready-at-grant lands.
   */
  async recoverWorkspaces(
    resolveBackend: ResolveBackend,
  ): Promise<ReadonlyMap<string, WorkspaceState>> {
    return await this.workspaces.recoverWorkspaces(resolveBackend);
  }

  /** Shares this database and clock; callers own retention policy per use. */
  workspaceReuse(policy: { readonly retainS: number }): WorkspaceReuseStore {
    return new WorkspaceReuseStore(this.db, () => this.now(), policy);
  }

  close(): void {
    this.db.close();
  }

  synchronousModeForTest(): unknown {
    return this.db.query("PRAGMA synchronous").get();
  }
}
