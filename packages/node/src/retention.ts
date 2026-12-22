import { type EnvSource, readEnv } from "@cell/executor";
import { type Database, SQLiteError } from "bun:sqlite";
import { setImmediate } from "node:timers/promises";

import { isPositiveInteger } from "./lease-schema.js";
import { eventTail } from "./lease-store-reader.js";
import { immediate } from "./lease-transactions.js";
import { invalidConfiguration } from "./node-service-error.js";
import { noInflightMove } from "./workspace-gc-store.js";
import { CREATE_RECLAIM_PROOF_TABLE, workspaceRetentionProof } from "./workspace-reclaim-proof.js";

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
    throw invalidConfiguration("Lease retention days must be a positive safe integer");
  }
  return days;
}

function parseDays(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  return /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
}

const RETENTION_OBJECTS: readonly { type: string; name: string; sql: string }[] = [
  {
    type: "table",
    name: "event_cursor_floor",
    sql: `CREATE TABLE IF NOT EXISTS event_cursor_floor (
      client TEXT PRIMARY KEY, id INTEGER NOT NULL
    ) STRICT`,
  },
  {
    type: "table",
    name: "workspace_reclaim_proof",
    sql: CREATE_RECLAIM_PROOF_TABLE,
  },
  {
    type: "index",
    name: "events_by_lease",
    sql: "CREATE INDEX IF NOT EXISTS events_by_lease ON events (leaseId, id)",
  },
  {
    type: "index",
    name: "leases_by_adopter",
    sql: "CREATE INDEX IF NOT EXISTS leases_by_adopter ON leases (movedTo)",
  },
];
const OBJECTS_PRESENT = `SELECT type, name FROM sqlite_schema
  WHERE (type = 'index' AND name IN ('events_by_lease', 'leases_by_adopter'))
    OR (type = 'table' AND name IN ('event_cursor_floor', 'workspace_reclaim_proof'))`;
const RECORD_CURSOR_FLOOR = `INSERT INTO event_cursor_floor (client, id) VALUES (?, ?)
  ON CONFLICT (client) DO UPDATE SET id = MAX(id, excluded.id)`;

// A reaped receipt follows actual removal. An absent receipt only proves that measurement
// found no tree; stage residue, publish markers and slot bindings can still exist.
const PRUNABLE_LEASE = `SELECT 1 FROM leases l WHERE l.id = $id
  AND l.state IN ('released', 'expired', 'preempted') AND l.cleanupPending = 0 AND l.busy = 0
  AND l.endedAtS < $cutoff AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND ${noInflightMove("l.id, l.movedTo")}
  AND ${workspaceRetentionProof("l")}
  AND (l.movedTo IS NOT '.quarantine' OR EXISTS (
    SELECT 1 FROM workspace_remainder r WHERE r.leaseId = l.id AND r.state IN ('reaped', 'absent')
  ))
  AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.leaseId = l.id)
  AND NOT EXISTS (SELECT 1 FROM workspace_remainder r WHERE r.leaseId = l.id AND r.state = 'removing')
  AND NOT EXISTS (SELECT 1 FROM workspace_purge p WHERE p.leaseId = l.id)
  AND NOT EXISTS (
    SELECT 1 FROM leases d WHERE d.movedTo = l.id AND NOT (${workspaceRetentionProof("d")})
  )`;

export const RETENTION_EVENT_PAGE = `SELECT id, leaseId, client, kind, atS FROM events
  WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`;
const DELETE_PREFIX = `DELETE FROM events WHERE id > ? AND id <= ?`;
const LEASE_REFERENCED = `SELECT 1 FROM events WHERE leaseId = ? LIMIT 1`;

type EventRow = { id: number; leaseId: string | null; client: string; kind: string; atS: number };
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
  db.query("DELETE FROM workspace_reclaim_proof WHERE leaseId = ?").run(id);
  db.query("DELETE FROM workspace_donor_usage WHERE leaseId = ?").run(id);
  db.query("DELETE FROM workspace_remainder WHERE leaseId = ?").run(id);
  db.query("DELETE FROM workspace_gc WHERE leaseId = ?").run(id);
  db.query("DELETE FROM leases WHERE id = ?").run(id);
}

function recordCursorFloors(db: Database, removed: readonly EventRow[]): void {
  for (const row of removed) {
    if (row.kind !== "cleaned" && row.kind !== "retire")
      db.query(RECORD_CURSOR_FLOOR).run(row.client, row.id);
  }
}

function prunePage(db: Database, pass: Pass, after: number): number | undefined {
  const candidates = db
    .query<EventRow, [number, number, number]>(RETENTION_EVENT_PAGE)
    .all(after, pass.tail, BATCH_SIZE);
  const leases = new Set<string>();
  let last = after;
  // In id order, the first fresh or non-prunable row is the retention floor. Checking only
  // one key range at a time avoids scanning the suffix under the writer lock.
  const removed: EventRow[] = [];
  for (const row of candidates) {
    if (!prunable(db, row, pass)) break;
    if (row.leaseId !== null) leases.add(row.leaseId);
    removed.push(row);
    last = row.id;
  }
  if (last === after) return undefined;
  recordCursorFloors(db, removed);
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
      const present = new Set(
        db
          .query<{ type: string; name: string }, []>(OBJECTS_PRESENT)
          .all()
          .map((row) => `${row.type}/${row.name}`),
      );
      const missing = RETENTION_OBJECTS.filter(
        (object) => !present.has(`${object.type}/${object.name}`),
      );
      // The one-time index build can touch the whole store. Leave it to scheduled
      // maintenance, never to the readiness path. v12 accepts additional objects.
      if (missing.length > 0 && startup) return;
      for (const object of missing) db.run(object.sql);
      await prunePages(db, pass, signal);
    } catch (error) {
      // If the normal database busy retries are exhausted, leave the rest for the next sweep.
      if (!(error instanceof SQLiteError) || (error.errno & 0xff) !== 5) throw error;
    }
  }
}
