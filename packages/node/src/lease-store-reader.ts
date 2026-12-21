import type { Database } from "bun:sqlite";

import { FIND_VISIBLE_EVENT } from "./lease-events-sql.js";
import {
  isInteger,
  type LeaseEvent,
  parseEvent,
  parseLease,
  type StoredLease,
} from "./lease-schema.js";
import { ACTIVE_POOL_USAGE, LIVE } from "./lease-store-sql.js";
import { optionalLease, positive } from "./lease-store-types.js";

export function activePoolUsage(
  db: Database,
  pool: string,
  now: number,
): { slots: number; memGiB: number; cpuPct: number } {
  return (
    db
      .query<{ slots: number; memGiB: number; cpuPct: number }, { pool: string; now: number }>(
        ACTIVE_POOL_USAGE,
      )
      .all({ pool, now })[0] ?? { slots: 0, memGiB: 0, cpuPct: 0 }
  );
}

export function activeLeaseCount(db: Database, client: string, now: number): number {
  return (
    db
      .query<{ count: number }, { client: string; now: number }>(
        `SELECT COUNT(*) AS count FROM leases WHERE client = $client AND ${LIVE}`,
      )
      .get({ client, now })?.count ?? 0
  );
}

export function lookupLease(db: Database, id: string): StoredLease | null {
  return optionalLease(db.query("SELECT * FROM leases WHERE id = ?").get(id));
}

export function unconfirmedUnits(db: Database): StoredLease[] {
  return db
    .query("SELECT * FROM leases WHERE state = 'active' OR cleanupPending = 1")
    .all()
    .map(parseLease);
}

export function pendingCleanup(db: Database): StoredLease[] {
  return db.query("SELECT * FROM leases WHERE cleanupPending = 1").all().map(parseLease);
}

export function eventTail(db: Database): number {
  const row = db
    .query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'events'")
    .get();
  return row?.seq ?? 0;
}

export function resolveCursor(db: Database, client: string, cursor: string): number | undefined {
  const event = db.query(FIND_VISIBLE_EVENT).get(cursor, client);
  return event === null ? undefined : parseEvent(event).id;
}

function eventPage(db: Database, client: string, afterId: number, limit: number): LeaseEvent[] {
  if (!isInteger(afterId) || afterId < 0) {
    throw new Error("Invalid lease event cursor");
  }
  positive(limit, "limit");
  return db
    .query("SELECT * FROM events WHERE client = ? AND id > ? ORDER BY id LIMIT ?")
    .all(client, afterId, limit)
    .map(parseEvent);
}

export class PrunedEventCursor extends Error {}

function canReplay(db: Database, client: string, after: number, resume: boolean): boolean {
  if (resume) return db.query("SELECT 1 FROM events WHERE id = ?").get(after) !== null;
  // A cursorless subscription starts at the sequence tail, which may already
  // have no row. It falls behind only if an event visible to its own client
  // after that position was pruned. Retention creates the floor table before
  // its first deletion, so its absence proves no deletion by this writer.
  const first = db.query<{ id: number }, []>("SELECT id FROM events ORDER BY id LIMIT 1").get();
  if (first !== null && first.id <= after + 1) return true;
  const table = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'event_cursor_floor'",
    )
    .get();
  if (table === null) return true;
  const floor = db
    .query<{ id: number }, [string]>("SELECT id FROM event_cursor_floor WHERE client = ?")
    .get(client);
  return (floor?.id ?? 0) <= after;
}

export function readEvents(
  db: Database,
  client: string,
  after: number,
  limit: number,
  resume?: boolean,
): LeaseEvent[] {
  if (resume === undefined) return eventPage(db, client, after, limit);
  // Check the position and read the page from one snapshot, even if a different
  // connection commits a retention batch in between.
  return db.transaction(() => {
    if (!canReplay(db, client, after, resume)) throw new PrunedEventCursor();
    return eventPage(db, client, after, limit);
  })();
}
