import type { WorkspaceTreeUsage } from "@cell/executor";
import type { Database } from "bun:sqlite";

import { isCount } from "./admission-gates.js";
import { INSERT_REAP_EVENT } from "./lease-events-sql.js";
import {
  isInteger,
  isText,
  type LeaseEvent,
  parseEvent,
  parseLease,
  type StoredLease,
} from "./lease-schema.js";
import { immediate } from "./lease-transactions.js";
import { LEGACY_BLOCKER, noInflightMove, UNUSED } from "./workspace-gc-sql.js";
import { CREATE_RECLAIM_PROOF_TABLE, neverProvisionedLease } from "./workspace-reclaim-proof.js";

export type GcScope = { readonly client: string | null; readonly retainS: number };
export type Position = { readonly endedAtS: number; readonly id: string };
type Receipt =
  | { readonly state: "claimed" }
  | { readonly state: "removing"; readonly usage: WorkspaceTreeUsage };
export type GcCandidate = Position & { readonly lease: StoredLease; readonly receipt: Receipt };
/** An ended lease the backend may hold artifacts of, although no receipt covers them. */
export type ReclaimCandidate = Position & {
  readonly lease: StoredLease;
};
/** A claimed row and whether its failures have parked it on the slow retry schedule. */
export type PurgeCandidate = GcCandidate & { readonly stuck: boolean };
type Claim = PurgeCandidate | "legacy-units-unproven" | undefined;

const ELIGIBLE = `
  l.workspaceOwned = 1 AND l.state IN ('released', 'expired', 'preempted')
  AND l.cleanupPending = 0 AND l.endedAtS <= $now - $retainS
  AND ($client IS NULL OR l.client = $client)
  AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND l.movedTo IS NULL AND ${noInflightMove("l.id")}
  AND NOT ${LEGACY_BLOCKER}`;
const BACKOFF_OVER = `NOT EXISTS (SELECT 1 FROM workspace_purge AS p
  WHERE p.leaseId = l.id AND p.nextAtS > $now)`;
// Only the claim waits for the backoff: a pass that already measured the tree may go on to
// remove it although an overlapping pass failed meanwhile.
const RETAINED = `${ELIGIBLE} AND ${BACKOFF_OVER}`;

// Quarantined rows have no retention wait: the tree was already judged suspect.
// A row whose purge keeps failing waits for its backoff; a stuck row is parked
// and only retried on its slow schedule.
const QUARANTINED_ROW = `
  l.movedTo = '.quarantine' AND l.tainted = 1
  AND l.state IN ('released', 'expired', 'preempted')
  AND l.cleanupPending = 0 AND l.endedAtS IS NOT NULL
  AND ($client IS NULL OR l.client = $client)
  AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND ${noInflightMove("l.id")}
  AND NOT ${LEGACY_BLOCKER}`;
const QUARANTINED = `${QUARANTINED_ROW} AND ${BACKOFF_OVER}`;
// The quarantine receipt may turn terminal only after the lease-name remainder
// has its own terminal receipt, so <root>/<id> never leaks behind a reaped row.
const QUARANTINE_READY = `${QUARANTINED}
  AND EXISTS (SELECT 1 FROM workspace_remainder AS r WHERE r.leaseId = l.id
    AND r.state IN ('reaped', 'absent'))`;

// A lease that ended between the adopt rename and its ownership marker leaves
// an unowned tree at its own id; the donor still points at it until this pass
// reaps it. A tainted adopter (movedTo set) belongs to the quarantine pass.
const INTERRUPTED_ADOPTION = `
  l.workspaceOwned = 0 AND l.movedTo IS NULL AND l.state <> 'active'
  AND l.cleanupPending = 0 AND l.endedAtS IS NOT NULL
  AND ($client IS NULL OR l.client = $client)
  AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND EXISTS (SELECT 1 FROM leases AS d WHERE d.movedTo = l.id
    AND NOT EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = d.id))
  AND ${noInflightMove("l.id")}
  AND NOT ${LEGACY_BLOCKER}`;

// A leaked or completed donor claim can settle once the ended adopter's tree
// has another GC path or was measured absent. Only the donor's paths are
// measured here, never the adopter's.
const STALE_CLAIM = `
  l.movedTo IS NOT NULL AND l.movedTo <> '.quarantine'
  AND l.state IN ('released', 'expired', 'preempted')
  AND l.cleanupPending = 0 AND l.endedAtS IS NOT NULL
  AND ($client IS NULL OR l.client = $client)
  AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND NOT EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = l.id)
  AND (t.id IS NULL OR (t.state <> 'active' AND t.cleanupPending = 0
    AND (t.workspaceOwned = 1 OR t.movedTo IS NOT NULL OR targetGc.state = 'absent')))
  AND ${noInflightMove("l.id, l.movedTo")}
  AND NOT ${LEGACY_BLOCKER}`;

/** Drop an ended lease's retained manifest hint once its tree has a terminal outcome. */
export const FORGET_MANIFEST = `DELETE FROM workspaces WHERE leaseId = $id
  AND EXISTS (SELECT 1 FROM leases WHERE id = $id AND state <> 'active')`;

const MARK_ABSENT = `INSERT INTO workspace_gc (leaseId, state, atS) VALUES ($id, 'absent', $now)
  ON CONFLICT (leaseId) DO NOTHING`;

// The artifact proof is separate from the tree receipt: only the dedicated retention-proof
// operation writes it. Retention alone interprets it; GC receipts and replies keep their
// existing meaning.
const RECLAIM_PROOF = `
  l.state IN ('released', 'expired', 'preempted')
  AND l.cleanupPending = 0
  AND ($client IS NULL OR l.client = $client)
  AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND ${noInflightMove("l.id, l.movedTo")}
  AND NOT ${LEGACY_BLOCKER}
  AND NOT EXISTS (SELECT 1 FROM workspace_reclaim_proof AS p WHERE p.leaseId = l.id)
  AND (EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = l.id
      AND g.state IN ('reaped', 'absent'))
    OR (NOT EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = l.id)
      AND ${neverProvisionedLease("l")}))`;
const MARK_RECLAIM_PROVEN = `INSERT INTO workspace_reclaim_proof (leaseId, atS) VALUES (?, ?)
  ON CONFLICT (leaseId) DO NOTHING`;

/**
 * The ended leases a backend is asked about in passes: those that never came to own a workspace, and
 * those whose terminal tree outcome still lacks a durable all-slot artifact proof.
 */
const ASKED_SETS = { unused: UNUSED, unproven: RECLAIM_PROOF } as const;
export type AskedSet = keyof typeof ASKED_SETS;

/**
 * Failed purge passes of one step. The measurement that reaches the cap gives up on the size and
 * the tree is removed uncredited; the removal that reaches it parks the row as stuck.
 */
export const PURGE_ATTEMPT_CAP = 5;
/** A parked row is retried at most once per this many seconds. */
export const STUCK_RETRY_S = 86_400;
/** The leases one pass asks a backend about in one question; the next pass goes on behind them. */
export const LEASES_PER_PASS = 256;
const PURGE_BACKOFF_S = 60;
const PURGE_BACKOFF_MAX_S = 3600;

/** The lease-name remainder of a quarantined row: unmeasured, measured, or terminal. */
export type RemainderReceipt =
  | { readonly state: "none" }
  | { readonly state: "done" }
  | { readonly state: "removing"; readonly usage: WorkspaceTreeUsage };

export type InterruptedAdoption = GcCandidate & { readonly donors: readonly string[] };
export type StaleClaim = Position & {
  readonly lease: StoredLease;
  readonly target: string;
  readonly taintOnRelease: boolean;
};

type RawReceipt = { state: unknown; bytes: unknown; inodes: unknown };

function decodeUsage({ bytes, inodes }: Omit<RawReceipt, "state">): WorkspaceTreeUsage {
  if (!isInteger(bytes) || !isCount(bytes) || !isInteger(inodes) || !isCount(inodes))
    throw new Error("Invalid workspace GC measurement");
  return { bytes, inodes };
}

type Params = Record<string, string | number | null>;

function cursor(after: Position | undefined): { end: number; after: string } {
  return { end: after?.endedAtS ?? Number.MIN_SAFE_INTEGER, after: after?.id ?? "" };
}

function endedAt(row: Record<string, unknown>): number {
  const endedAtS = row["endedAtS"];
  if (!isInteger(endedAtS)) throw new Error("Invalid workspace GC retention timestamp");
  return endedAtS;
}

export class WorkspaceGcStore {
  private readonly db: Database;
  private readonly clock: () => number;
  /** Where the next pass goes on, for each question and client scope it is not at the start of. */
  private readonly askedUpTo = {
    unused: new Map<string | null, Position>(),
    unproven: new Map<string | null, Position>(),
  };

  constructor(db: Database, clock: () => number) {
    this.db = db;
    this.clock = clock;
  }

  setOwned(id: string, owned: boolean): void {
    this.db.run("UPDATE leases SET workspaceOwned = ? WHERE id = ?", [owned ? 1 : 0, id]);
  }

  /** Create the optional proof table only when lifecycle retention opted in to proof collection. */
  ensureReclaimProofs(): void {
    this.db.run(CREATE_RECLAIM_PROOF_TABLE);
  }

  /**
   * The ended leases of one pass over a set; a read, never a receipt. A pass starts behind the last
   * lease `asked` recorded and at the first one once none is left there, so leases that stay in the
   * set keep no other from its turn.
   */
  page(set: AskedSet, scope: GcScope): ReclaimCandidate[] {
    const eligible = ASKED_SETS[set];
    const after = this.askedUpTo[set].get(scope.client);
    const page = this.candidates(eligible, scope, after);
    if (page.length > 0 || after === undefined) return page;
    return this.candidates(eligible, scope, undefined);
  }

  /** Has the next pass go on behind this lease, or start again at the first one. */
  asked(set: AskedSet, scope: GcScope, last: Position | undefined): void {
    if (last === undefined) this.askedUpTo[set].delete(scope.client);
    else this.askedUpTo[set].set(scope.client, { endedAtS: last.endedAtS, id: last.id });
  }

  /** Nothing is left for the lease, so later passes need not ask the backend again. */
  markUnusedAbsent(id: string, scope: GcScope): void {
    immediate(this.db, () => {
      const now = this.clock();
      const current = this.db
        .query<Record<string, unknown>, Params>(
          `SELECT 1 FROM leases AS l WHERE l.id = $id AND ${UNUSED}`,
        )
        .get({ ...scope, now, id });
      if (current !== null) this.db.query<never, Params>(MARK_ABSENT).run({ id, now });
    });
  }

  private candidates(
    eligible: string,
    scope: GcScope,
    after: Position | undefined,
  ): ReclaimCandidate[] {
    return this.db
      .query<Record<string, unknown>, Params>(
        `SELECT l.* FROM leases AS l WHERE ${eligible}
          AND (l.endedAtS, l.id) > ($end, $after)
        ORDER BY l.endedAtS, l.id LIMIT $limit`,
      )
      .all({ ...scope, now: this.clock(), ...cursor(after), limit: LEASES_PER_PASS })
      .map((row) => {
        const lease = parseLease(row);
        return { id: lease.id, endedAtS: endedAt(row), lease };
      });
  }

  /** Persist a successful artifact sweep after rechecking that the lease still needs it. */
  recordReclaimProof(id: string, scope: GcScope): boolean {
    return immediate(this.db, () => {
      const now = this.clock();
      const current = this.db
        .query<Record<string, unknown>, Params>(
          `SELECT 1 FROM leases AS l WHERE l.id = $id AND ${RECLAIM_PROOF}`,
        )
        .get({ ...scope, now, id });
      if (current === null) return false;
      this.db.run(MARK_RECLAIM_PROVEN, [id, now]);
      return true;
    });
  }

  claimRetained(scope: GcScope, after: Position | undefined): Claim {
    return immediate(this.db, () => {
      const claimed = this.claimNext(RETAINED, scope, after);
      if (claimed !== undefined) return this.withParking(claimed);
      return this.db.query(`SELECT 1 WHERE ${LEGACY_BLOCKER}`).get() === null
        ? undefined
        : "legacy-units-unproven";
    });
  }

  /** Quarantined rows follow the same receipt machine; only the eligibility differs. */
  claimQuarantined(scope: GcScope, after: Position | undefined): PurgeCandidate | undefined {
    return immediate(this.db, () => {
      const claimed = this.claimNext(QUARANTINED, scope, after);
      return claimed === undefined ? undefined : this.withParking(claimed);
    });
  }

  private withParking(claimed: GcCandidate): PurgeCandidate {
    const parked = this.db
      .query("SELECT 1 FROM workspace_purge WHERE leaseId = ? AND stuck = 1")
      .get(claimed.id);
    return { ...claimed, stuck: parked !== null };
  }

  /** Parked quarantined rows in scope still waiting for their slow retry. */
  parkedQuarantined(scope: GcScope, limit: number): string[] {
    return this.db
      .query<{ readonly id: unknown }, Params>(
        `SELECT l.id FROM leases AS l JOIN workspace_purge AS p ON p.leaseId = l.id
        WHERE ${QUARANTINED_ROW} AND p.stuck = 1 AND p.nextAtS > $now
        ORDER BY l.endedAtS, l.id LIMIT $limit`,
      )
      .all({ ...scope, now: this.clock(), limit })
      .map((row) => row.id)
      .filter(isText);
  }

  remainder(id: string): RemainderReceipt {
    const row = this.db
      .query<RawReceipt, [string]>(
        "SELECT state, bytes, inodes FROM workspace_remainder WHERE leaseId = ?",
      )
      .get(id);
    if (row === null) return { state: "none" };
    return row.state === "removing"
      ? { state: "removing", usage: decodeUsage(row) }
      : { state: "done" };
  }

  /**
   * Persist the lease-name measurement while the row is still a live quarantine
   * claim. The first writer wins, so concurrent passes share one receipt; an
   * ineligible row returns undefined and nothing is written.
   */
  prepareRemainder(
    id: string,
    scope: GcScope,
    usage: WorkspaceTreeUsage | undefined,
  ): RemainderReceipt | undefined {
    return immediate(this.db, () => {
      const now = this.clock();
      if (this.current(id, scope, now, QUARANTINED_ROW) === undefined) return undefined;
      if (usage !== undefined && (!isCount(usage.bytes) || !isCount(usage.inodes)))
        return undefined;
      const { changes } = this.db.run(
        `INSERT INTO workspace_remainder (leaseId, state, bytes, inodes, atS) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (leaseId) DO NOTHING`,
        [
          id,
          usage === undefined ? "absent" : "removing",
          usage?.bytes ?? null,
          usage?.inodes ?? null,
          now,
        ],
      );
      if (changes === 1) this.clearBackoff(id);
      return this.remainder(id);
    });
  }

  /** Credit the remainder only on its removing -> reaped transition. */
  finishRemainder(id: string): WorkspaceTreeUsage | undefined {
    const now = this.clock();
    const row = this.db
      .query<Omit<RawReceipt, "state">, [number, string]>(
        `UPDATE workspace_remainder SET state = 'reaped', atS = ?
        WHERE leaseId = ? AND state = 'removing' RETURNING bytes, inodes`,
      )
      .get(now, id);
    return row === null ? undefined : decodeUsage(row);
  }

  /**
   * A lease ended between the adopt rename and its ownership marker leaves a
   * tree at its own id that ordinary GC can never select. The claim writes the
   * same receipt as retained rows, so concurrent passes credit it at most once;
   * the cursor lets a pass skip an orphan that failed and reach the rest.
   */
  claimInterruptedAdoption(
    scope: GcScope,
    after: Position | undefined,
  ): InterruptedAdoption | undefined {
    return immediate(this.db, () => {
      const claimed = this.claimNext(INTERRUPTED_ADOPTION, scope, after);
      if (claimed === undefined) return undefined;
      return { ...claimed, donors: this.donorsOf(claimed.id) };
    });
  }

  /** The next leaked or completed donor claim after the cursor; a read, never a receipt. */
  nextStaleClaim(scope: GcScope, after: Position | undefined): StaleClaim | undefined {
    const row = this.db
      .query<Record<string, unknown>, Params>(
        `SELECT l.*, CASE WHEN t.workspaceOwned = 0 AND t.movedTo IS NULL
            AND targetGc.state = 'absent' THEN 0 ELSE 1 END AS taintOnRelease
          FROM leases AS l
          LEFT JOIN leases AS t ON t.id = l.movedTo
          LEFT JOIN workspace_gc AS targetGc ON targetGc.leaseId = t.id
          WHERE ${STALE_CLAIM} AND (l.endedAtS, l.id) > ($end, $after)
        ORDER BY l.endedAtS, l.id LIMIT 1`,
      )
      .get({ ...scope, now: this.clock(), ...cursor(after) });
    if (row === null) return undefined;
    const target = row["movedTo"];
    if (!isText(target)) throw new Error("Invalid reuse claim target");
    const lease = parseLease(row);
    return {
      id: lease.id,
      endedAtS: endedAt(row),
      lease,
      target,
      taintOnRelease: row["taintOnRelease"] !== 0,
    };
  }

  /** The donor's tree is at neither of its own paths: the rename landed or the tree is gone. */
  markClaimAbsent(id: string, target: string): void {
    immediate(this.db, () => {
      const held = this.db
        .query<Record<string, unknown>, Params>(
          `SELECT 1 FROM leases AS l WHERE l.id = $id AND l.movedTo = $target
            AND NOT EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = l.id)`,
        )
        .get({ id, target });
      if (held === null) return;
      this.db.query<never, Params>(MARK_ABSENT).run({ id, now: this.clock() });
      this.db.query<never, Params>(FORGET_MANIFEST).run({ id });
    });
  }

  private claimNext(
    eligible: string,
    scope: GcScope,
    after: Position | undefined,
  ): GcCandidate | undefined {
    const now = this.clock();
    const row = this.db
      .query<Record<string, unknown>, Params>(
        `
      SELECT l.* FROM leases AS l LEFT JOIN workspace_gc AS g ON g.leaseId = l.id
      WHERE ${eligible} AND (g.state IS NULL OR g.state IN ('claimed','removing'))
        AND (l.endedAtS, l.id) > ($end, $after)
      ORDER BY l.endedAtS, l.id LIMIT 1
    `,
      )
      .get({ ...scope, now, ...cursor(after) });
    if (row === null) return undefined;
    const lease = parseLease(row);
    const endedAtS = endedAt(row);
    // The eligibility check and claim share acquire's write lock. Lease IDs are never
    // reused, and no new mount can borrow this ID once the lease has ended.
    this.db.run(
      `
      INSERT INTO workspace_gc (leaseId, state, atS) VALUES (?, 'claimed', ?)
      ON CONFLICT (leaseId) DO NOTHING
    `,
      [lease.id, now],
    );
    const receipt = this.current(lease.id, scope, now, eligible);
    if (receipt === undefined) throw new Error("Missing workspace GC claim");
    return { id: lease.id, endedAtS, lease, receipt };
  }

  private donorsOf(id: string): string[] {
    return this.db
      .query<{ readonly id: unknown }, Params>(
        `
      SELECT d.id FROM leases AS d WHERE d.movedTo = $id
        AND NOT EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = d.id)
    `,
      )
      .all({ id })
      .map((donor) => donor.id)
      .filter(isText);
  }

  private current(id: string, scope: GcScope, now: number, eligible: string): Receipt | undefined {
    const row = this.db
      .query<RawReceipt, Params>(
        `
      SELECT g.state, g.bytes, g.inodes FROM workspace_gc AS g
        JOIN leases AS l ON l.id = g.leaseId
      WHERE l.id = $id AND ${eligible} AND g.state IN ('claimed', 'removing')
    `,
      )
      .get({ id, ...scope, now });
    if (row === null) return undefined;
    return row.state === "claimed"
      ? { state: "claimed" }
      : { state: "removing", usage: decodeUsage(row) };
  }

  /** Recheck before deletion and make the measurement durable before calling the backend. */
  prepareRemoval(
    id: string,
    scope: GcScope,
    measurement?: { readonly usage: WorkspaceTreeUsage | undefined },
  ): WorkspaceTreeUsage | undefined {
    return immediate(this.db, () => this.prepare(id, scope, measurement, ELIGIBLE));
  }

  prepareQuarantineRemoval(
    id: string,
    scope: GcScope,
    measurement?: { readonly usage: WorkspaceTreeUsage | undefined },
  ): WorkspaceTreeUsage | undefined {
    return immediate(this.db, () => this.prepare(id, scope, measurement, QUARANTINE_READY));
  }

  /**
   * An absent orphan's receipt hands its donor claims to the stale-claim pass.
   * Keep the claims until that pass checks the donors' own paths.
   */
  prepareOrphanRemoval(
    id: string,
    scope: GcScope,
    measurement?: { readonly usage: WorkspaceTreeUsage | undefined },
  ): WorkspaceTreeUsage | undefined {
    return immediate(this.db, () => this.prepare(id, scope, measurement, INTERRUPTED_ADOPTION));
  }

  private prepare(
    id: string,
    scope: GcScope,
    measurement: { readonly usage: WorkspaceTreeUsage | undefined } | undefined,
    eligible: string,
  ): WorkspaceTreeUsage | undefined {
    const now = this.clock();
    const receipt = this.current(id, scope, now, eligible);
    if (receipt?.state === "removing") return receipt.usage;
    if (receipt === undefined || measurement === undefined) return undefined;
    const { usage } = measurement;
    if (usage === undefined) {
      this.db.run("UPDATE workspace_gc SET state = 'absent', atS = ? WHERE leaseId = ?", [now, id]);
      this.settle(id);
      return undefined;
    }
    if (!isCount(usage.bytes) || !isCount(usage.inodes)) return undefined;
    this.db.run(
      `
      UPDATE workspace_gc SET state = 'removing', bytes = ?, inodes = ?, atS = ? WHERE leaseId = ?
    `,
      [usage.bytes, usage.inodes, now, id],
    );
    this.clearBackoff(id);
    return usage;
  }

  /** A terminal receipt spends the manifest hint and any purge backoff. */
  private settle(id: string): void {
    this.db.query<never, Params>(FORGET_MANIFEST).run({ id });
    this.clearBackoff(id);
  }

  /** Each durable step (a measurement, then a removal) has the whole backoff to itself. */
  private clearBackoff(id: string): void {
    this.db.run("DELETE FROM workspace_purge WHERE leaseId = ?", [id]);
  }

  finishRemoval(id: string): { usage: WorkspaceTreeUsage; event: LeaseEvent } | undefined {
    return immediate(this.db, () => {
      const now = this.clock();
      const usage = this.reap(id, now);
      if (usage === undefined) return undefined;
      const event = parseEvent(this.db.query(INSERT_REAP_EVENT).get(now, id));
      return { usage, event };
    });
  }

  /**
   * Credit an orphan once, then give every donor that pointed at it a terminal
   * receipt: those rows are never selectable again and never ordinary GC rows.
   */
  finishOrphanRemoval(id: string): WorkspaceTreeUsage | undefined {
    return immediate(this.db, () => {
      const now = this.clock();
      const usage = this.reap(id, now);
      if (usage === undefined) return undefined;
      for (const donor of this.donorsOf(id)) {
        this.db.query<never, Params>(MARK_ABSENT).run({ id: donor, now });
        this.db.query<never, Params>(FORGET_MANIFEST).run({ id: donor });
      }
      return usage;
    });
  }

  private reap(id: string, now: number): WorkspaceTreeUsage | undefined {
    const row = this.db
      .query<Omit<RawReceipt, "state">, [number, string]>(
        `
      UPDATE workspace_gc SET state = 'reaped', atS = ?
      WHERE leaseId = ? AND state = 'removing'
      RETURNING bytes, inodes
    `,
      )
      .get(now, id);
    if (row === null) return undefined;
    const usage = decodeUsage(row);
    this.settle(id);
    return usage;
  }

  /** Whether one more failure reaches the cap. False while an overlapping pass's backoff runs. */
  lastPurgeAttempt(id: string): boolean {
    return (
      this.db
        .query("SELECT 1 FROM workspace_purge WHERE leaseId = ? AND attempts >= ? AND nextAtS <= ?")
        .get(id, PURGE_ATTEMPT_CAP - 1, this.clock()) !== null
    );
  }

  /**
   * Persist a failed purge pass (a measurement or a removal): the row waits out
   * an exponential backoff and, at the cap, is parked as stuck and retried at
   * most once per STUCK_RETRY_S. Overlapping passes count one failure, and a row
   * another pass made terminal gets no backoff, which would outlive its receipt.
   */
  recordPurgeFailure(id: string): "retry" | "stuck" {
    return immediate(this.db, () => {
      const now = this.clock();
      const row = this.db
        .query<{ attempts: number; nextAtS: number; stuck: number }, [string]>(
          "SELECT attempts, nextAtS, stuck FROM workspace_purge WHERE leaseId = ?",
        )
        .get(id);
      if (row !== null && row.nextAtS > now) return row.stuck === 1 ? "stuck" : "retry";
      const claimed = this.db
        .query("SELECT 1 FROM workspace_gc WHERE leaseId = ? AND state IN ('claimed', 'removing')")
        .get(id);
      if (claimed === null) return "retry";
      const attempts = (row?.attempts ?? 0) + 1;
      const stuck = attempts >= PURGE_ATTEMPT_CAP;
      const delay = stuck
        ? STUCK_RETRY_S
        : Math.min(PURGE_BACKOFF_S * 2 ** (attempts - 1), PURGE_BACKOFF_MAX_S);
      this.db.run(
        `INSERT INTO workspace_purge (leaseId, attempts, nextAtS, stuck) VALUES (?, ?, ?, ?)
        ON CONFLICT (leaseId) DO UPDATE SET attempts = excluded.attempts,
          nextAtS = excluded.nextAtS, stuck = excluded.stuck`,
        [id, attempts, now + delay, stuck ? 1 : 0],
      );
      return stuck ? "stuck" : "retry";
    });
  }
}
