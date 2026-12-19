import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { migrate } from "../src/lease-schema.js";
import { createLeaseStateProbe, hasLeaseSchema } from "../src/lease-state-probe.js";
import { temporaryDatabase } from "./fixtures.js";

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
  {
    kind: "an unexpected events trigger",
    sql: `
      CREATE TRIGGER ignore_events BEFORE INSERT ON events BEGIN SELECT RAISE(IGNORE); END;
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

function migratedFileDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}

function outcome(probe: () => boolean): boolean {
  try {
    return probe();
  } catch {
    return false;
  }
}

// Kills: taking the lease writer lock on every readiness scrape instead of reusing a fresh write-probe verdict.
test("the lease write probe reuses a fresh verdict while the schema is unchanged", () => {
  using file = temporaryDatabase();
  using db = migratedFileDatabase(file.path);
  const probe = createLeaseStateProbe({ now: () => 0, writeTtlMs: 10 });
  expect(probe(db)).toBe(true);
  using locker = new Database(file.path);
  locker.run("BEGIN IMMEDIATE");
  try {
    expect(outcome(() => probe(db))).toBe(true);
  } finally {
    locker.run("ROLLBACK");
  }
});

// Kills: treating the insert-write probe as successful without validating the row it returns.
test("the lease write probe validates a row suppressed by a temporary trigger", () => {
  using db = schemaDatabase();
  db.run(`CREATE TEMP TRIGGER ignore_health_probe BEFORE INSERT ON main.events
    WHEN NEW.client = 'health' BEGIN SELECT RAISE(IGNORE); END`);
  expect(hasLeaseSchema(db)).toBe(true);
  const probe = createLeaseStateProbe({ now: () => 0 });
  expect(outcome(() => probe(db))).toBe(false);
});

// Kills: keying the schema-fingerprint cache only by user_version, so a schema change at head passes stale metadata.
test("a schema change at the same user version invalidates the cached fingerprint", () => {
  using db = schemaDatabase();
  const probe = createLeaseStateProbe({ now: () => 0 });
  expect(probe(db)).toBe(true);
  db.run("DROP INDEX occupied_slots");
  expect(probe(db)).toBe(false);
});

// Kills: retrying a failed journal write on every scrape, or keeping a negative verdict after its TTL expires.
test("the lease write probe caches failure and retries it after the TTL", () => {
  using file = temporaryDatabase();
  using db = migratedFileDatabase(file.path);
  let now = 0;
  const probe = createLeaseStateProbe({ now: () => now, writeTtlMs: 10 });
  expect(probe(db)).toBe(true);
  using locker = new Database(file.path);
  locker.run("BEGIN IMMEDIATE");
  now = 10;
  try {
    expect(outcome(() => probe(db))).toBe(false);
  } finally {
    locker.run("ROLLBACK");
  }
  expect(outcome(() => probe(db))).toBe(false);
  now = 20;
  expect(probe(db)).toBe(true);
});
