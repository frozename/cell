import { type EnvSource, readEnv } from "@cell/executor";
import { type Database, SQLiteError } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";

import { isPositiveInteger } from "./lease-schema.js";
import { eventTail } from "./lease-store-reader.js";
import { immediate } from "./lease-transactions.js";
import { noInflightMove } from "./workspace-gc-store.js";

const DAY_S = 86_400;
const BATCH_SIZE = 64;
const PAGES_PER_PASS = 4;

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

const INDEXES = `CREATE INDEX IF NOT EXISTS events_by_lease ON events (leaseId, id);
  CREATE INDEX IF NOT EXISTS leases_by_adopter ON leases (movedTo);`;
const INDEXES_PRESENT = `SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'index'
  AND name IN ('events_by_lease', 'leases_by_adopter')`;

// A reaped receipt follows actual removal. An absent receipt only proves that measurement
// found no tree; stage residue, publish markers and slot bindings can still exist.
const PRUNABLE_LEASE = `SELECT 1 FROM leases l WHERE l.id = $id
  AND l.state IN ('released', 'expired', 'preempted') AND l.cleanupPending = 0 AND l.busy = 0
  AND l.endedAtS < $cutoff AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND ${noInflightMove("l.id, l.movedTo")}
  AND EXISTS (SELECT 1 FROM workspace_gc g WHERE g.leaseId = l.id AND g.state = 'reaped')
  AND (l.movedTo IS NOT '.quarantine' OR EXISTS (
    SELECT 1 FROM workspace_remainder r WHERE r.leaseId = l.id AND r.state = 'reaped'
  ))
  AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.leaseId = l.id)
  AND NOT EXISTS (SELECT 1 FROM workspace_remainder r WHERE r.leaseId = l.id AND r.state = 'removing')
  AND NOT EXISTS (SELECT 1 FROM workspace_purge p WHERE p.leaseId = l.id)
  AND NOT EXISTS (
    SELECT 1 FROM leases d WHERE d.movedTo = l.id AND NOT EXISTS (
      SELECT 1 FROM workspace_gc g WHERE g.leaseId = d.id AND g.state IN ('reaped', 'absent')
    )
  )`;

export const RETENTION_EVENT_PAGE = `SELECT id, leaseId, atS FROM events
  WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`;
const DELETE_PREFIX = `DELETE FROM events WHERE id > ? AND id <= ?`;
const LEASE_REFERENCED = `SELECT 1 FROM events WHERE leaseId = ? LIMIT 1`;

type EventRow = { id: number; leaseId: string | null; atS: number };
type Pass = {
  cutoff: number;
  now: number;
  tail: number;
  inFlight: (id: string) => boolean;
};

function prunable(db: Database, { leaseId, atS }: EventRow, pass: Pass): boolean {
  if (atS >= pass.cutoff) return false;
  if (leaseId === null) return true;
  return (
    !pass.inFlight(leaseId) &&
    db.query(PRUNABLE_LEASE).get({ id: leaseId, cutoff: pass.cutoff, now: pass.now }) !== null
  );
}

function removeLease(db: Database, id: string): void {
  if (db.query(LEASE_REFERENCED).get(id) !== null) return;
  db.query("DELETE FROM workspace_donor_usage WHERE leaseId = ?").run(id);
  db.query("DELETE FROM workspace_remainder WHERE leaseId = ?").run(id);
  db.query("DELETE FROM workspace_gc WHERE leaseId = ?").run(id);
  db.query("DELETE FROM leases WHERE id = ?").run(id);
}

function prunePage(db: Database, pass: Pass, after: number): number | undefined {
  const candidates = db
    .query<EventRow, [number, number, number]>(RETENTION_EVENT_PAGE)
    .all(after, pass.tail, BATCH_SIZE);
  const leases = new Set<string>();
  let last = after;
  // In id order, the first fresh or non-prunable row is the retention floor. Checking only
  // one key range at a time avoids scanning the suffix under the writer lock.
  for (const row of candidates) {
    if (!prunable(db, row, pass)) break;
    if (row.leaseId !== null) leases.add(row.leaseId);
    last = row.id;
  }
  if (last === after) return undefined;
  db.query(DELETE_PREFIX).run(after, last);
  for (const id of leases) removeLease(db, id);
  return last === candidates.at(-1)?.id && candidates.length === BATCH_SIZE ? last : undefined;
}

async function prunePages(db: Database, pass: Pass, signal: AbortSignal): Promise<void> {
  // Committed prefix deletion is the durable bookmark across invocations and restarts.
  let after = 0;
  for (let page = 0; page < PAGES_PER_PASS; page++) {
    if (signal.aborted) return;
    const last = immediate(db, () => prunePage(db, pass, after));
    if (last === undefined || last === pass.tail) return;
    after = last;
    await setImmediate();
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
    startup = false,
  ): Promise<void> {
    const { db } = this;
    try {
      const pass = { cutoff: now - days * DAY_S, now, tail: eventTail(db), inFlight };
      if (signal.aborted || pass.tail === 0) return;
      if (db.query<{ count: number }, []>(INDEXES_PRESENT).get()?.count !== 2) {
        // The one-time index build can touch the whole store. Leave it to scheduled
        // maintenance, never to the readiness path. v12 accepts additional indexes.
        if (startup) return;
        immediate(db, () => db.run(INDEXES));
      }
      await prunePages(db, pass, signal);
    } catch (error) {
      // If the normal database busy retries are exhausted, leave the rest for the next sweep.
      if (!(error instanceof SQLiteError) || (error.errno & 0xff) !== 5) throw error;
    }
  }
}
