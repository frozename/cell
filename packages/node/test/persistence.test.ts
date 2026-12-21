import type { SandboxExecClaimsV1 } from "@cell/contract";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { LeaseEvent } from "../src/lease-schema.js";

import { LeaseStoreError } from "../src/lease-store-error.js";
import { LeaseStore } from "../src/lease-store.js";
import { immediate } from "../src/lease-transactions.js";
import {
  clock,
  grant,
  limits,
  stripFixtureV5,
  stripReuseColumns,
  temporaryDatabase,
  thrownBy,
} from "./fixtures.js";

function withBackfilledCursors(events: LeaseEvent[], db: Database): LeaseEvent[] {
  const cursorById = db.query<{ cursor: string }, [number]>(
    "SELECT cursor FROM events WHERE id = ?",
  );
  return events.map((event) => {
    const row = cursorById.get(event.id);
    if (row === null) throw new Error("Missing migrated event");
    expect(row.cursor).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    return { ...event, cursor: row.cursor };
  });
}

// Kills: opening a new database without recording the schema migration, rerunning it, or accepting a future schema.
test("schema version is durable and newer databases are refused", () => {
  using fresh = temporaryDatabase();
  const store = new LeaseStore(fresh.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  store.close();
  using read = new Database(fresh.path);
  expect(read.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
  const reopened = new LeaseStore(fresh.path, clock);
  expect(reopened.list("c").leases.map((lease) => lease.id)).toEqual(["a"]);
  reopened.close();
  using future = temporaryDatabase();
  using newer = new Database(future.path, { create: true });
  newer.run("PRAGMA user_version = 14");
  expect(() => new LeaseStore(future.path, clock)).toThrow(
    "Unsupported lease database schema version 14",
  );
  const refusal = thrownBy(() => {
    new LeaseStore(future.path, clock).close();
  });
  expect(refusal).toBeInstanceOf(LeaseStoreError);
  if (refusal instanceof LeaseStoreError) {
    expect(refusal.code).toBe("schema-newer-than-build");
    expect(refusal.found).toBe(14);
    expect(refusal.supported).toBe(13);
  }
  expect(newer.query("PRAGMA user_version").get()).toEqual({ user_version: 14 });
  expect(newer.query("SELECT name FROM sqlite_schema").all()).toEqual([]);
});

// Kills: moving live-unit discovery under the write lock or applying its snapshot to grants made during discovery.
test("restart lists live lease IDs outside the write lock", () => {
  using database = temporaryDatabase();
  const writer = new LeaseStore(database.path, clock);
  expect(writer.acquire(grant, limits).granted).toBe(true);
  const store = new LeaseStore(database.path, clock, () => {
    expect(writer.acquire({ ...grant, id: "during", slot: "s2" }, limits).granted).toBe(true);
    return new Set([grant.id]);
  });
  expect(store.list("c").leases.map(({ id, state }) => [id, state])).toEqual([
    ["a", "active"],
    ["during", "active"],
  ]);
  store.close();
  writer.close();
});

// Kills: discarding or replacing the recorded reason, accepting blank retirement fields, or scoping retirement globally.
test("slot retirement is validated and records the first failure", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(() => store.retireSlot("", "slot", "failed")).toThrow("pool");
  expect(() => store.retireSlot("p", " ", "failed")).toThrow("slot");
  expect(() => store.retireSlot("p", "slot", " ")).toThrow("reason");
  expect(store.retireSlot("p", "s", "cleanup failed").changed).toBe(true);
  expect(store.retireSlot("p", "s", "later failure").changed).toBe(false);
  expect(store.acquire(grant, limits).granted).toBe(false);
  expect(store.acquire({ ...grant, pool: "other" }, limits).granted).toBe(true);
  using read = new Database(database.path);
  expect(read.query("SELECT pool, slot, reason, atS FROM retired").all()).toEqual([
    { pool: "p", slot: "s", reason: "cleanup failed", atS: 100 },
  ]);
  store.close();
});

// Kills: trusting SQL's static row type instead of validating decoded lease/event data.
test("database rows are validated before exposure", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  using write = new Database(database.path);
  write.run("UPDATE events SET kind = 'not-an-event'");
  expect(() => store.readEvents("c", 0, 1)).toThrow("Invalid lease event row");
  write.run("UPDATE leases SET kind = 'not-a-kind'");
  expect(() => store.list("c")).toThrow("Invalid stored lease row");
  store.close();
});

// Kills: emitting events outside their transition transaction or losing, misordering or leaking outbox rows.
test("outbox events are durable, scoped and atomic with lifecycle changes", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  using write = new Database(database.path);
  write.run(`CREATE TRIGGER reject_event BEFORE INSERT ON events
    WHEN NEW.kind IN ('acquire', 'release')
    BEGIN SELECT RAISE(FAIL, 'outbox unavailable'); END`);
  expect(() => store.acquire(grant, limits)).toThrow("outbox unavailable");
  expect(store.list("c").leases).toEqual([]);
  expect(store.readEvents("c", 0, 10)).toEqual([]);
  write.run("DROP TRIGGER reject_event");
  const acquired = store.acquire(grant, limits).transitions;
  const other = store.acquire(
    { ...grant, id: "b", client: "other", slot: "s2" },
    limits,
  ).transitions;
  const renewed = store.renew("a", "c", 19).transitions;
  write.run(`CREATE TRIGGER reject_event BEFORE INSERT ON events
    WHEN NEW.kind = 'release' BEGIN SELECT RAISE(ROLLBACK, 'release outbox unavailable'); END`);
  expect(() => store.release("a", "c")).toThrow("release outbox unavailable");
  expect(store.list("c").leases[0]).toMatchObject({ state: "active", cleanupPending: false });
  expect(store.readEvents("c", 0, 10)).toEqual([...acquired, ...renewed]);
  write.run("DROP TRIGGER reject_event");
  const released = store.release("a", "c").transitions;
  const retired = store.retireSlot("p", "s", "cleanup failed").transitions;
  const cleaned = store.markCleaned("a").transitions;
  store.close();

  const reopened = new LeaseStore(database.path, clock);
  const events = reopened.readEvents("c", 0, 10);
  expect(events).toEqual([...acquired, ...renewed, ...released, ...retired, ...cleaned]);
  expect(events).toMatchObject([
    { client: "c", leaseId: "a", atS: 100, kind: "acquire", expiresAtS: 110, reason: null },
    { client: "c", leaseId: "a", atS: 100, kind: "renew", expiresAtS: 119, reason: null },
    { client: "c", leaseId: "a", atS: 100, kind: "release" },
    { client: "c", leaseId: "a", atS: 100, kind: "retire", reason: "cleanup failed" },
    { client: "c", leaseId: "a", atS: 100, kind: "cleaned" },
  ]);
  expect(events.map((event) => event.id)).toEqual([1, 3, 4, 5, 6]);
  expect(reopened.readEvents("c", 1, 1)).toEqual(renewed);
  expect(reopened.readEvents("other", 0, 10)).toEqual(other);
  expect(reopened.readEvents("other", 2, 10)).toEqual([]);
  reopened.close();
});

// Kills: overriding the original write error with a secondary rollback error.
test("rollback errors do not replace the primary failure", () => {
  const primary = new Error("primary write failure");
  const statements: string[] = [];
  const connection = {
    inTransaction: true,
    run(sql: string): void {
      statements.push(sql);
      if (sql === "ROLLBACK") {
        throw new Error("rollback failed");
      }
    },
    close(): void {
      statements.push("close");
      throw new Error("close failed");
    },
  };
  expect(() =>
    immediate(connection, () => {
      throw primary;
    }),
  ).toThrow(primary);
  expect(statements).toEqual(["BEGIN IMMEDIATE", "ROLLBACK", "close"]);
});

// Kills: discarding v1 leases, their cleanup hold or outbox when migrating to fractional memory.
test("v1 rows and outbox survive the memory and admission metadata migration", () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  expect(initial.acquire(grant, limits).granted).toBe(true);
  expect(initial.release(grant.id, grant.client).changed).toBe(true);
  const leases = initial.list(grant.client).leases.map((lease) => ({ ...lease, grant: null }));
  const events = initial.readEvents(grant.client, 0, 10);
  initial.close();
  using old = new Database(database.path);
  stripFixtureV5(old);
  old.run(`
    ALTER TABLE leases ADD COLUMN memoryGiB INTEGER NOT NULL DEFAULT 0;
    UPDATE leases SET memoryGiB = memGiB;
    ALTER TABLE leases DROP COLUMN memGiB;
    ALTER TABLE leases RENAME COLUMN memoryGiB TO memGiB;
    ALTER TABLE leases DROP COLUMN flavour;
    ALTER TABLE leases DROP COLUMN effectivePriority;
    ALTER TABLE leases DROP COLUMN preemptible;
    PRAGMA user_version = 1;
  `);
  const migrated = new LeaseStore(database.path, clock);
  expect(migrated.list(grant.client).leases).toEqual(leases);
  expect(migrated.readEvents(grant.client, 0, 10)).toEqual(withBackfilledCursors(events, old));
  expect(migrated.acquire({ ...grant, id: "b", memGiB: 0.25 }, limits)).toMatchObject({
    granted: false,
    reason: "ConcurrencyCap",
  });
  expect(migrated.markCleaned(grant.id).changed).toBe(true);
  expect(migrated.acquire({ ...grant, id: "b", memGiB: 0.25 }, limits)).toMatchObject({
    granted: true,
    lease: { memGiB: 0.25 },
  });
  expect(old.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
  migrated.close();
});

// Kills: discarding v2 lease/outbox rows or creating a workspace table without strict readiness or lease binding.
test("v2 leases survive migration to a strict, lease-bound workspace table", () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  expect(initial.acquire(grant, limits).granted).toBe(true);
  const leases = initial.list(grant.client).leases.map((lease) => ({ ...lease, grant: null }));
  const events = initial.readEvents(grant.client, 0, 10);
  initial.close();
  using old = new Database(database.path);
  stripFixtureV5(old);
  old.run("DROP TABLE IF EXISTS workspaces; PRAGMA user_version = 2");
  const migrated = new LeaseStore(database.path, clock);
  expect(migrated.list(grant.client).leases).toEqual(leases);
  expect(migrated.readEvents(grant.client, 0, 10)).toEqual(withBackfilledCursors(events, old));
  expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
  expect(old.query("SELECT * FROM workspaces").all()).toEqual([]);
  old.run("PRAGMA foreign_keys = ON");
  const insert = old.query("INSERT INTO workspaces VALUES (?, '[]', ?, ?)");
  expect(() => insert.run("missing", 1, 1)).toThrow("FOREIGN KEY");
  expect(() => insert.run(grant.id, 2, 1)).toThrow("CHECK");
  expect(() => insert.run(grant.id, 1, "not an integer")).toThrow("cannot store");
  migrated.close();
});

// Kills: omitting migration 7, discarding issued verbs, rewriting bare limits, or failing to validate bound verbs.
test("v6 upgrades bare resources and interim exec grant envelopes to separate columns", () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  const envelope = { ...grant, id: "b", slot: "s2" };
  expect(initial.acquire(grant, limits).granted).toBe(true);
  expect(initial.acquire(envelope, limits).granted).toBe(true);
  initial.close();
  using db = new Database(database.path);
  stripReuseColumns(db);
  db.run("ALTER TABLE leases DROP COLUMN execVerbs; PRAGMA user_version = 6");
  const verbs: SandboxExecClaimsV1["verbs"] = ["hello", "version"];
  db.run("UPDATE leases SET limits = ? WHERE id = ?", [
    JSON.stringify({ limits: envelope.limits, execVerbs: verbs }),
    envelope.id,
  ]);
  const migrated = new LeaseStore(database.path, clock);
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    const columns = db.query("SELECT id, limits, execVerbs FROM leases ORDER BY id");
    expect(columns.all()).toEqual([
      { id: grant.id, limits: JSON.stringify(grant.limits), execVerbs: null },
      {
        id: envelope.id,
        limits: JSON.stringify(envelope.limits),
        execVerbs: JSON.stringify(verbs),
      },
    ]);
    expect(migrated.lookupLease(envelope.id)?.grant).toEqual({
      tag: envelope.tag,
      workspaceKey: envelope.workspaceKey,
      limits: envelope.limits,
      execVerbs: verbs,
    });
    expect(() => {
      migrated.bindExecVerbs(envelope.id, ["hello", "version", "exec", "run"]);
    }).toThrow("Cannot bind an exec grant");
    migrated.bindExecVerbs(grant.id, ["hello", "version"]);
    expect(columns.get()).toEqual({
      id: grant.id,
      limits: JSON.stringify(grant.limits),
      execVerbs: JSON.stringify(verbs),
    });
    db.run("UPDATE leases SET execVerbs = ? WHERE id = ?", ['["hello","hello"]', envelope.id]);
    expect(() => migrated.lookupLease(envelope.id)).toThrow();
  } finally {
    migrated.close();
  }
});

// Kills: skipping the v7 upgrade, dropping old leases, or omitting per-lease uniqueness and cascade.
test("v7 upgrades leases to strict, lease-scoped execution IDs", () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  const second = { ...grant, id: "b", slot: "s2" };
  expect(initial.acquire(grant, limits).granted).toBe(true);
  expect(initial.acquire(second, limits).granted).toBe(true);
  initial.close();
  using db = new Database(database.path);
  stripReuseColumns(db);
  db.run("DROP TABLE IF EXISTS exec_ids; PRAGMA user_version = 7");
  const upgraded = new LeaseStore(database.path, clock);
  try {
    expect(upgraded.lookupLease(grant.id)).toMatchObject({ id: grant.id });
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    db.run("PRAGMA foreign_keys = ON");
    const claim = db.query("INSERT INTO exec_ids (leaseId, execId) VALUES (?, ?)");
    claim.run(grant.id, "shared-id");
    claim.run(second.id, "shared-id");
    expect(() => claim.run(grant.id, "shared-id")).toThrow("UNIQUE constraint");
    expect(() => claim.run("missing", "shared-id")).toThrow("FOREIGN KEY constraint");
    db.run("DELETE FROM events WHERE leaseId = ?", [grant.id]);
    db.run("DELETE FROM leases WHERE id = ?", [grant.id]);
    expect(db.query("SELECT leaseId, execId FROM exec_ids").all()).toEqual([
      { leaseId: second.id, execId: "shared-id" },
    ]);
  } finally {
    upgraded.close();
  }
});
