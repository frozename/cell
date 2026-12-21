import { OpaqueCursor } from "@cell/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits, stripFixtureV6, temporaryDatabase } from "./fixtures.js";

// Kills: omitting migration 6, requiring a lease for a refusal, accepting a null lease for a
// lifecycle event, dropping the lease foreign key, or allowing a duplicated cursor.
test("a fresh v6 outbox enforces event shape and foreign-key constraints", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  store.close();
  using db = new Database(database.path);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 12 });
  db.run("PRAGMA foreign_keys = ON");
  const insert = db.query(
    "INSERT INTO events (leaseId, client, kind, reason, atS, cursor) VALUES (?, 'c', ?, ?, 100, ?)",
  );
  expect(() => insert.run("a", "refuse", "Draining", "with_lease")).toThrow("CHECK");
  expect(() => insert.run(null, "release", null, "without_lease")).toThrow("CHECK");
  expect(() => insert.run("unknown", "release", null, "missing_lease")).toThrow("FOREIGN KEY");
  expect(() => insert.run(null, "refuse", "Draining", null)).toThrow("NOT NULL");
  expect(insert.run(null, "refuse", "Draining", "manual_cursor").changes).toBe(1);
  expect(() => insert.run(null, "refuse", "Draining", "manual_cursor")).toThrow("UNIQUE");
});

// Kills: not persisting all grant fields, changing them on renewal, or returning unvalidated limits.
test("the original grant snapshot round-trips across renew and restart", () => {
  using database = temporaryDatabase();
  const snapshot = {
    tag: "Build label",
    workspaceKey: "e".repeat(64),
    limits: { memGiB: 3, cpuPct: 100, pids: 7, timeoutS: 29, outputMaxBytes: 1024 },
  };
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire({ ...grant, ...snapshot }, limits)).toMatchObject({
    granted: true,
    lease: { grant: snapshot },
  });
  expect(store.renew(grant.id, grant.client, 15)).toMatchObject({
    kind: "renewed",
    expiresAtS: 115,
  });
  store.close();
  const reopened = new LeaseStore(database.path, clock);
  expect(reopened.list(grant.client).leases).toMatchObject([
    { grant: snapshot, class: grant.class, createdAtS: 100, expiresAtS: 115 },
  ]);
  using db = new Database(database.path);
  db.run("UPDATE leases SET limits = '{\"memGiB\":3}'");
  expect(() => reopened.list(grant.client)).toThrow("Invalid stored lease grant snapshot");
  db.run("UPDATE leases SET limits = '{'");
  expect(() => reopened.list(grant.client)).toThrow("Invalid stored lease grant snapshot");
  db.run("UPDATE leases SET limits = NULL");
  expect(() => reopened.list(grant.client)).toThrow("Invalid stored lease grant snapshot");
  reopened.close();
});

// Kills: returning a shared numeric ID, reusing a cursor, resolving an unowned/internal/pruned
// event, encoding a global row ID in a cursor, or paging inclusively or across clients.
test("opaque cursor lookup is client-visible and pages strictly after the resolved event", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  store.workspaceGc.setOwned(grant.id, true);
  const refusal = store.recordRefusal("other", "Draining");
  expect(store.release(grant.id, grant.client).changed).toBe(true);
  expect(store.retireSlot(grant.pool, grant.slot, "unavailable").changed).toBe(true);
  expect(store.markCleaned(grant.id).changed).toBe(true);
  const scope = { client: grant.client, retainS: 0 };
  const usage = { bytes: 1, inodes: 1 };
  expect(store.workspaceGc.claimRetained(scope, undefined)).toMatchObject({ id: grant.id });
  expect(store.workspaceGc.prepareRemoval(grant.id, scope, { usage })).toEqual(usage);
  expect(store.workspaceGc.finishRemoval(grant.id)).toMatchObject({ event: { kind: "reap" } });
  const [acquired, released, retired, cleaned, reaped] = store.readEvents(grant.client, 0, 10);
  if (!acquired || !released || !retired || !cleaned || !reaped)
    throw new Error("Missing outbox event");
  const events = [acquired, refusal, released, retired, cleaned, reaped];
  expect(events.map(({ kind }) => kind)).toEqual([
    "acquire",
    "refuse",
    "release",
    "retire",
    "cleaned",
    "reap",
  ]);
  for (const { id, cursor } of events) {
    expect(cursor).not.toBe(`e_${String(id)}`);
    expect(cursor).not.toBe(`e_${id.toString(16)}`);
  }
  const cursors = events.map(({ cursor }) => cursor);
  expect(new Set(cursors).size).toBe(events.length);
  for (const cursor of cursors) {
    expect(OpaqueCursor.safeParse(cursor).success).toBe(true);
    expect(cursor).not.toMatch(/^\d+$/);
    expect(cursor).toMatch(/^e_[0-9a-f]{32}$/);
  }
  const position = store.resolveCursor(grant.client, acquired.cursor);
  expect(position).toBe(acquired.id);
  if (position === undefined) throw new Error("Missing visible position");
  expect(store.readEvents(grant.client, position, 1)).toEqual([released]);
  expect(store.resolveCursor("other", refusal.cursor)).toBe(refusal.id);
  expect(store.resolveCursor(grant.client, reaped.cursor)).toBe(reaped.id);
  for (const cursor of [
    refusal.cursor,
    retired.cursor,
    cleaned.cursor,
    "unknown_cursor",
    String(acquired.id),
  ]) {
    expect(store.resolveCursor(grant.client, cursor)).toBeUndefined();
  }
  using db = new Database(database.path);
  db.run("DELETE FROM events WHERE id = ?", [acquired.id]);
  expect(store.resolveCursor(grant.client, acquired.cursor)).toBeUndefined();
  store.close();
});

// Kills: associating a refusal with a lease, not persisting its reason, or committing a row before parsing it.
test("refusals are parsed and persisted without a lease", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  using db = new Database(database.path);
  db.run(`CREATE TRIGGER corrupt_refusal AFTER INSERT ON events WHEN NEW.reason = 'LoadHigh'
    BEGIN UPDATE events SET reason = 'invalid' WHERE id = NEW.id;
    SELECT RAISE(FAIL, 'event rejected'); END`);
  expect(() => store.recordRefusal("client", "LoadHigh")).toThrow("event rejected");
  expect(store.readEvents("client", 0, 10)).toEqual([]);
  expect(() => {
    db.run(`CREATE TRIGGER invalid_refusal BEFORE INSERT ON events WHEN NEW.reason = 'InodesLow'
      BEGIN INSERT INTO events (leaseId, client, kind, reason, atS, cursor)
        VALUES (NULL, NEW.client, 'refuse', 'invalid', NEW.atS, NEW.cursor);
      SELECT RAISE(IGNORE); END`);
    store.recordRefusal("client", "InodesLow");
  }).toThrow("Invalid lease event row");
  expect(store.readEvents("client", 0, 10)).toEqual([]);
  const refusal = store.recordRefusal("client", "Draining");
  store.close();
  const { cursor, ...payload } = refusal;
  expect(cursor).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  expect(payload).toEqual({
    id: 1,
    kind: "refuse",
    leaseId: null,
    client: "client",
    reason: "Draining",
    atS: 100,
    expiresAtS: null,
  });
  const reopened = new LeaseStore(database.path, clock);
  expect(reopened.readEvents("client", 0, 10)).toEqual([refusal]);
  expect(reopened.list("client").leases).toEqual([]);
  expect(reopened.recordRefusal(" ", "Draining")).toMatchObject({ client: " ", kind: "refuse" });
  expect(() => reopened.recordRefusal("", "Draining")).toThrow("Invalid lease event row");
  db.run("UPDATE events SET reason = 'invalid' WHERE client = 'client'");
  expect(() => reopened.readEvents("client", 0, 10)).toThrow("Invalid lease event row");
  reopened.close();
});

// Kills: dropping v5 rows, synthesizing a grant for a legacy lease, reusing positions of pruned
// events, dropping the client index, or backfilling a shared, sequential, constant or unstable cursor.
test("v5 outbox migration preserves leases, events and their positions", () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  expect(initial.acquire(grant, limits).granted).toBe(true);
  expect(
    initial.acquire({ ...grant, id: "b", client: "other", slot: "other-slot" }, limits).granted,
  ).toBe(true);
  expect(initial.renew(grant.id, grant.client, 15).kind).toBe("renewed");
  expect(initial.renew(grant.id, grant.client, 19).kind).toBe("renewed");
  const leases = initial.list(grant.client).leases.map((lease) => ({ ...lease, grant: null }));
  initial.close();
  using db = new Database(database.path);
  stripFixtureV6(db);
  db.run("PRAGMA user_version = 5; DELETE FROM events WHERE id = 4");
  const before = db
    .query<Record<string, unknown> & { id: number }, []>("SELECT * FROM events ORDER BY id")
    .all();
  expect(before).toHaveLength(3);

  const migrated = new LeaseStore(database.path, clock);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 12 });
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.query("PRAGMA index_info(client_events)").all()).toEqual([
    { seqno: 0, cid: 2, name: "client" },
    { seqno: 1, cid: 0, name: "id" },
  ]);
  expect(migrated.list(grant.client).leases).toEqual(leases);
  const rows = db
    .query<Record<string, unknown> & { id: number; cursor: string }, []>(
      "SELECT id, leaseId, client, kind, reason, atS, expiresAtS, cursor FROM events ORDER BY id",
    )
    .all();
  expect(rows.map(({ cursor: _cursor, ...event }) => event)).toEqual(before);
  for (const { id, cursor } of rows) {
    expect(cursor).not.toBe(`e_${String(id)}`);
    expect(cursor).not.toBe(`e_${id.toString(16)}`);
  }
  const cursors = rows.map(({ cursor }) => cursor);
  expect(new Set(cursors).size).toBe(3);
  for (const cursor of cursors) {
    expect(OpaqueCursor.safeParse(cursor).success).toBe(true);
    expect(cursor).not.toMatch(/^\d+$/);
    expect(cursor).toMatch(/^e_[0-9a-f]{32}$/);
  }
  expect(migrated.recordRefusal(grant.client, "Draining").id).toBe(5);
  migrated.close();
  const reopened = new LeaseStore(database.path, clock);
  expect(db.query("SELECT * FROM events WHERE id < 5 ORDER BY id").all()).toEqual(rows);
  expect(reopened.resolveCursor(grant.client, cursors[0] ?? "")).toBe(1);
  reopened.close();
});
