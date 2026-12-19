import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { migrate } from "../src/lease-schema.js";
import { hasLeaseSchema } from "../src/lease-state-probe.js";

function schemaDatabase(): Database {
  const db = new Database(":memory:", { strict: true });
  db.run("PRAGMA foreign_keys = ON");
  migrate(db);
  expect(hasLeaseSchema(db)).toBe(true);
  return db;
}

const incompatibleShapes = [
  {
    kind: "a non-unique occupied_slots index",
    sql: `
      DROP INDEX occupied_slots;
      CREATE INDEX occupied_slots ON leases (pool, slot)
        WHERE state = 'active' OR cleanupPending = 1;
    `,
  },
  {
    kind: "an incomplete occupied_slots column list",
    sql: `
      DROP INDEX occupied_slots;
      CREATE UNIQUE INDEX occupied_slots ON leases (pool)
        WHERE state = 'active' OR cleanupPending = 1;
    `,
  },
  {
    kind: "a changed occupied_slots predicate",
    sql: `
      DROP INDEX occupied_slots;
      CREATE UNIQUE INDEX occupied_slots ON leases (pool, slot)
        WHERE state = 'active';
    `,
  },
  {
    kind: "an occupied_slots predicate string with changed case",
    sql: `
      DROP INDEX occupied_slots;
      CREATE UNIQUE INDEX occupied_slots ON leases (pool, slot)
        WHERE state = 'ACTIVE' OR cleanupPending = 1;
    `,
  },
  {
    kind: "a no-op require_workspace_owner trigger body",
    sql: `
      DROP TRIGGER require_workspace_owner;
      CREATE TRIGGER require_workspace_owner BEFORE INSERT ON leases
        WHEN NEW.workspaceOwned <> 1 BEGIN SELECT 1; END;
    `,
  },
  {
    kind: "a require_workspace_owner trigger on the wrong event",
    sql: `
      DROP TRIGGER require_workspace_owner;
      CREATE TRIGGER require_workspace_owner BEFORE UPDATE ON leases
        WHEN NEW.workspaceOwned <> 1
        BEGIN SELECT RAISE(ABORT, 'lease workspace ownership is required'); END;
    `,
  },
  {
    kind: "events.atS with the wrong type",
    sql: `
      DROP TABLE events;
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, leaseId TEXT NOT NULL REFERENCES leases(id),
        client TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, atS TEXT NOT NULL, expiresAtS INTEGER,
        cursor TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE INDEX client_events ON events (client, id);
    `,
  },
  {
    kind: "events.atS without its NOT NULL constraint",
    sql: `
      DROP TABLE events;
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, leaseId TEXT NOT NULL REFERENCES leases(id),
        client TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, atS INTEGER, expiresAtS INTEGER,
        cursor TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE INDEX client_events ON events (client, id);
    `,
  },
  {
    kind: "events.leaseId without its lease foreign key",
    sql: `
      DROP TABLE events;
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, leaseId TEXT NOT NULL,
        client TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, atS INTEGER NOT NULL, expiresAtS INTEGER,
        cursor TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE INDEX client_events ON events (client, id);
    `,
  },
  {
    kind: "a changed workspace_move default",
    sql: `
      DROP TABLE workspace_move;
      CREATE TABLE workspace_move (
        leaseId TEXT PRIMARY KEY REFERENCES leases(id),
        atS INTEGER NOT NULL,
        failures INTEGER NOT NULL DEFAULT 1 CHECK (failures >= 0)
      ) STRICT;
    `,
  },
  {
    kind: "retired without its primary key",
    sql: `
      DROP TABLE retired;
      CREATE TABLE retired (
        pool TEXT NOT NULL, slot TEXT NOT NULL, reason TEXT NOT NULL, atS INTEGER NOT NULL
      ) STRICT;
    `,
  },
] as const;

// Kills: comparing only object and column names, so semantic index, trigger or column drift still passes the schema probe.
test.each(incompatibleShapes)("the schema probe rejects $kind", ({ sql }) => {
  using db = schemaDatabase();
  db.run(sql);
  expect(hasLeaseSchema(db)).toBe(false);
});

// Kills: comparing sqlite_master SQL byte-for-byte and rejecting whitespace-only or case-only differences.
test("the schema probe accepts whitespace and case representation differences", () => {
  using db = schemaDatabase();
  db.run(`
    DROP INDEX occupied_slots;
    DROP TRIGGER require_workspace_owner;
    create unique index OCCUPIED_SLOTS on LEASES
      (POOL, slot)
         WHERE state = 'active'
           OR cleanupPending = 1;
    create trigger REQUIRE_WORKSPACE_OWNER before insert on LEASES
      WHEN NEW.workspaceOwned <> 1 BEGIN
        SELECT RAISE(ABORT, 'lease workspace ownership is required');
      END;
    DROP TABLE retired;
    create table RETIRED(POOL TEXT NOT NULL,SLOT TEXT NOT NULL,reason TEXT NOT NULL,
      atS INTEGER NOT NULL,primary key(pool,slot)) strict;
  `);
  expect(hasLeaseSchema(db)).toBe(true);
});
