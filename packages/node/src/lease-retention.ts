import type { NodeSandboxRefusal } from "@cell/contract";
import type { Database } from "bun:sqlite";

import { INSERT_LEASE_EVENT } from "./lease-events-sql.js";
import { type LeaseEvent, parseEvent } from "./lease-schema.js";
import { immediate } from "./lease-transactions.js";

// A refusal repeats the reply the caller already holds. Keep one row per client and reason
// until a lifecycle event for that client follows it, so the outbox does not scale with attempts.
const OPEN_REFUSAL = `
  SELECT * FROM events
  WHERE client = $client AND kind = 'refuse' AND reason = $reason
    AND id > COALESCE((SELECT MAX(id) FROM events WHERE client = $client AND kind <> 'refuse'), 0)
  ORDER BY id DESC LIMIT 1
`;

export function recordRefusalEvent(
  db: Database,
  client: string,
  reason: NodeSandboxRefusal,
  now: number,
): LeaseEvent {
  return immediate(db, () =>
    parseEvent(
      db.query(OPEN_REFUSAL).get({ client, reason }) ??
        db.query(INSERT_LEASE_EVENT).get(null, client, "refuse", reason, now, null),
    ),
  );
}

// Replay protection only matters while the lease is active: every verb checks liveness first.
export function forgetExecIds(db: Database, leaseId: string): void {
  db.run("DELETE FROM exec_ids WHERE leaseId = ?", [leaseId]);
}

export function forgetEndedExecIds(db: Database): void {
  db.run("DELETE FROM exec_ids WHERE leaseId IN (SELECT id FROM leases WHERE state <> 'active')");
}
