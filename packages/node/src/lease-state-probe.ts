import type { Database } from "bun:sqlite";

import { INSERT_LEASE_EVENT } from "./lease-events-sql.js";
import { hasLeaseSchema } from "./lease-schema.js";

function rollbackProbe(db: Database): void {
  if (!db.inTransaction) return;
  try {
    db.run("ROLLBACK");
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Readiness probe for the lease store: the schema the store needs is present and the journal can
 * be written. The write happens inside a transaction that is always rolled back.
 */
export function probeLeaseState(db: Database): boolean {
  db.run("BEGIN IMMEDIATE");
  let usable = false;
  try {
    if (hasLeaseSchema(db)) {
      // Exercise the journal write without publishing an event or advancing its sequence.
      db.query(INSERT_LEASE_EVENT).get(null, "health", "refuse", "Draining", 0, null);
      usable = true;
    }
  } finally {
    rollbackProbe(db);
  }
  return usable;
}
