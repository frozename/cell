import type { Database } from "bun:sqlite";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { StoredGrantSnapshot } from "../src/lease-schema.js";
import type { AcquireLeaseInput, PoolLimits } from "../src/lease-store.js";

export const grantSnapshot = {
  tag: "test grant",
  workspaceKey: "a".repeat(64),
  limits: { memGiB: 3, cpuPct: 100, pids: 10, timeoutS: 60, outputMaxBytes: 1024 },
} satisfies StoredGrantSnapshot;

export const grant: Readonly<AcquireLeaseInput> = Object.freeze({
  ...grantSnapshot,
  id: "a",
  client: "c",
  kind: "check",
  class: "class-a",
  pool: "p",
  slot: "s",
  memGiB: 3,
  cpuPct: 100,
  ttlS: 10,
  maxTtlS: 20,
  idleTtlS: null,
});

export const limits: Readonly<PoolLimits> = Object.freeze({
  slots: 5,
  memGiB: 30,
  cpuQuotaPct: 500,
});
export const clock = (): number => 100;

/** Columns and their index that did not exist in the v9 shape these tests synthesize. */
export function stripReuseColumns(db: Database): void {
  db.run("DROP INDEX leases_reuse");
  db.run("DROP INDEX leases_by_adopter");
  db.run("DROP INDEX retention_leases");
  db.run("DROP INDEX retention_event_age");
  db.run("DROP INDEX events_by_lease");
  for (const column of [
    "movedTo",
    "adoptedAtS",
    "tainted",
    "needsRevalidation",
    "unitReplacementAtS",
  ]) {
    db.run(`ALTER TABLE leases DROP COLUMN ${column}`);
  }
}

export function stripFixtureV6(db: Database): void {
  // leases_reuse indexes workspaceKey, which the drops below remove.
  stripReuseColumns(db);
  db.run(`
    ALTER TABLE leases DROP COLUMN execVerbs;
    ALTER TABLE leases DROP COLUMN tag;
    ALTER TABLE leases DROP COLUMN workspaceKey;
    ALTER TABLE leases DROP COLUMN limits;
    ALTER TABLE events RENAME TO events_v6;
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, leaseId TEXT NOT NULL REFERENCES leases(id),
      client TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, atS INTEGER NOT NULL, expiresAtS INTEGER
    ) STRICT;
    INSERT INTO events SELECT id, leaseId, client, kind, reason, atS, expiresAtS FROM events_v6;
    DROP TABLE events_v6;
    CREATE INDEX client_events ON events (client, id);
  `);
}

/** Tests that synthesize an older schema from a freshly populated database need its actual shape. */
export function stripFixtureV5(db: Database): void {
  stripFixtureV6(db);
  db.run(`
    DROP TRIGGER require_workspace_owner;
    DROP INDEX workspace_gc_order;
    DROP TABLE workspace_gc;
    ALTER TABLE leases DROP COLUMN endedAtS;
    ALTER TABLE leases DROP COLUMN workspaceOwned;
  `);
}

export function thrownBy(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

export function temporaryDatabase(): { path: string; [Symbol.dispose]: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "cell-node-"));
  return {
    path: join(directory, "leases.sqlite"),
    [Symbol.dispose](): void {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
