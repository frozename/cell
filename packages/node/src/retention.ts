import { type EnvSource, readEnv } from "@cell/executor";
import { type Database, SQLiteError } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";

import { isPositiveInteger } from "./lease-schema.js";
import { immediate } from "./lease-transactions.js";
import { noInflightMove } from "./workspace-gc-store.js";

const DAY_S = 86_400;
const BATCH_SIZE = 64;
const ENDED = `state IN ('released', 'expired', 'preempted') AND cleanupPending = 0 AND busy = 0`;

export function resolveLeaseRetentionDays(
  configured: number | undefined,
  source?: EnvSource,
): number | undefined {
  const raw = readEnv("CELL_LEASE_RETENTION_DAYS", source);
  const days = configured ?? parseDays(raw);
  if (days !== undefined && !isPositiveInteger(days)) {
    throw new TypeError("Lease retention days must be a positive safe integer");
  }
  return days;
}

function parseDays(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  return /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
}

type LeasePosition = { endedAtS: number; id: string };
type EventPosition = { atS: number; id: number };
type EventCandidate = EventPosition & { leaseId: string };
type Candidate = LeasePosition & { reclaimProven: 0 | 1 };

const LEASE_PAGE = `
  SELECT l.endedAtS, l.id, EXISTS (
    SELECT 1 FROM workspace_gc g WHERE g.leaseId = l.id AND g.state IN ('absent', 'reaped')
  ) AS reclaimProven
  FROM leases l
  WHERE ${ENDED} AND (l.endedAtS, l.id) > (?, ?) AND l.endedAtS < ?
  ORDER BY l.endedAtS, l.id LIMIT ?`;

// An unresolved donor can still use the target's row/receipt to decide how to settle its claim.
const QUIESCENT = `(l.state <> 'preempted' OR l.expiresAtS <= ?)
  AND ${noInflightMove("l.id, l.movedTo")}`;

const WORKSPACE_SETTLED = `SELECT 1 FROM leases l WHERE l.id = ? AND ${QUIESCENT}
  AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.leaseId = l.id)
  AND NOT EXISTS (SELECT 1 FROM workspace_remainder r WHERE r.leaseId = l.id AND r.state = 'removing')
  AND NOT EXISTS (SELECT 1 FROM workspace_purge p WHERE p.leaseId = l.id)
  AND NOT EXISTS (
    SELECT 1 FROM leases d WHERE d.movedTo = l.id AND NOT EXISTS (
      SELECT 1 FROM workspace_gc g WHERE g.leaseId = d.id AND g.state IN ('absent', 'reaped')
    )
  )`;

const EVENT_PAGE = `SELECT atS, id, leaseId FROM events WHERE leaseId IS NOT NULL
  AND (atS, id) > (?, ?) AND atS < ? ORDER BY atS, id LIMIT ?`;

const PRUNE_OLD_EVENT = `DELETE FROM events WHERE id = ? AND EXISTS (
  SELECT 1 FROM leases l WHERE l.id = events.leaseId AND ${ENDED} AND ${QUIESCENT}
)`;

function removeLease(db: Database, id: string): void {
  // Removing a receipt by itself would make workspace GC or reuse rediscover the lease.
  db.query("DELETE FROM workspace_donor_usage WHERE leaseId = ?").run(id);
  db.query("DELETE FROM workspace_remainder WHERE leaseId = ?").run(id);
  db.query("DELETE FROM workspace_gc WHERE leaseId = ?").run(id);
  db.query("DELETE FROM leases WHERE id = ?").run(id);
}

function pruneLeaseEvents(db: Database, id: string, limit: number): number {
  return db
    .query(
      "DELETE FROM events WHERE id IN (SELECT id FROM events WHERE leaseId = ? ORDER BY id LIMIT ?)",
    )
    .run(id, limit).changes;
}

function pruneLeasePage(
  db: Database,
  cutoff: number,
  now: number,
  after: LeasePosition,
  inFlight: (id: string) => boolean,
): LeasePosition | undefined {
  let remaining = BATCH_SIZE;
  let position = after;
  const candidates = db
    .query<Candidate, [number, string, number, number]>(LEASE_PAGE)
    .all(after.endedAtS, after.id, cutoff, BATCH_SIZE);
  for (const { reclaimProven, ...row } of candidates) {
    const { id } = row;
    if (reclaimProven && !inFlight(id) && db.query(WORKSPACE_SETTLED).get(id, now) !== null) {
      remaining -= pruneLeaseEvents(db, id, remaining);
      // Resume at this same lease if its event history may need another transaction.
      if (remaining === 0) return position;
      removeLease(db, id);
    }
    position = row;
  }
  return candidates.length === BATCH_SIZE ? position : undefined;
}

function pruneEventPage(
  db: Database,
  cutoff: number,
  now: number,
  after: EventPosition,
  inFlight: (id: string) => boolean,
): EventPosition | undefined {
  const page = db
    .query<EventCandidate, [number, number, number, number]>(EVENT_PAGE)
    .all(after.atS, after.id, cutoff, BATCH_SIZE);
  for (const { id, leaseId } of page) {
    if (!inFlight(leaseId)) db.query(PRUNE_OLD_EVENT).run(id, now);
  }
  return page.length === BATCH_SIZE ? page.at(-1) : undefined;
}

async function prunePages<T>(
  db: Database,
  first: T,
  prune: (after: T) => T | undefined,
  signal: AbortSignal,
): Promise<void> {
  let after: T | undefined = first;
  while (after !== undefined && !signal.aborted) {
    const position: T = after;
    after = immediate(db, () => prune(position));
    if (after !== undefined) await setImmediate();
  }
}

export class LifecycleRetentionStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async prune(
    days: number,
    now: number,
    inFlight: (id: string) => boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const cutoff = now - days * DAY_S;
    // If the normal database busy retries are exhausted, leave the rest for the next sweep.
    try {
      await this.prunePass(cutoff, now, inFlight, signal);
    } catch (error) {
      if (!(error instanceof SQLiteError) || (error.errno & 0xff) !== 5) throw error;
    }
  }

  private async prunePass(
    cutoff: number,
    now: number,
    inFlight: (id: string) => boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const start = Number.MIN_SAFE_INTEGER;
    const { db } = this;
    await prunePages(
      db,
      { endedAtS: start, id: "" },
      (after) => pruneLeasePage(db, cutoff, now, after, inFlight),
      signal,
    );
    await prunePages(
      db,
      { atS: start, id: 0 },
      (after) => pruneEventPage(db, cutoff, now, after, inFlight),
      signal,
    );
  }
}
