import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";

const tuple = { client: "client-a", namespace: "a".repeat(64), cacheKey: "b".repeat(64) };
const record = { manifestSha256: "c".repeat(64), bytes: 1024, inodes: 4 };

// Kills: a non-STRICT table or a missing length check.
test("v8 migrates to three strict, tuple-scoped dependency tables", () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  expect(initial.acquire(grant, limits).granted).toBe(true);
  initial.close();
  using db = new Database(database.path);
  db.run(`
    DROP TABLE IF EXISTS dependency_entries;
    DROP TABLE IF EXISTS dependency_quarantine;
    DROP TABLE IF EXISTS dependency_views;
    PRAGMA user_version = 8;
  `);
  const migrated = new LeaseStore(database.path, clock);
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
    expect(migrated.lookupLease(grant.id)).toMatchObject({ id: grant.id });
    const tables = db
      .query<{ name: string; sql: string }, []>(
        "SELECT name, sql FROM sqlite_schema WHERE name GLOB 'dependency_*' ORDER BY name",
      )
      .all();
    expect(tables.map(({ name }) => name)).toEqual([
      "dependency_entries",
      "dependency_quarantine",
      "dependency_views",
    ]);
    expect(tables.every(({ sql }) => sql.includes("STRICT"))).toBe(true);
    const put = db.query("INSERT INTO dependency_entries VALUES (?, ?, ?, ?, ?, 4, 100, 100)");
    const { client, namespace, cacheKey } = tuple;
    expect(() => put.run(client, namespace, cacheKey, record.manifestSha256, "bad")).toThrow(
      "cannot store",
    );
    expect(() => put.run(client, namespace.slice(1), cacheKey, record.manifestSha256, 1)).toThrow(
      "CHECK",
    );
    expect(db.query("PRAGMA foreign_key_list(dependency_views)").get()).toMatchObject({
      table: "leases",
      from: "leaseId",
      to: "id",
      on_delete: "CASCADE",
    });
  } finally {
    migrated.close();
  }
});

// Kills: keying quarantine by cacheKey alone, or never expiring it.
test("quarantine persists across reopen and purges only the expired tuple", () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  try {
    initial.dependencyCache.quarantine(tuple, 600, "initial failure");
    initial.dependencyCache.quarantine(tuple, 700, "replacement failure");
  } finally {
    initial.close();
  }
  const reopened = new LeaseStore(database.path, clock);
  try {
    const cache = reopened.dependencyCache;
    const otherClient = { ...tuple, client: "client-b" };
    const otherNamespace = { ...tuple, namespace: "f".repeat(64) };
    expect(cache.quarantinedUntil(tuple, 699)).toBe(700);
    expect(cache.quarantinedUntil(otherClient, 699)).toBeUndefined();
    expect(cache.quarantinedUntil(otherNamespace, 699)).toBeUndefined();
    cache.quarantine(otherClient, 800, "unrelated failure");
    cache.quarantine(otherNamespace, 900, "unrelated failure");
    expect(cache.quarantinedUntil(tuple, 700)).toBeUndefined();
    using db = new Database(database.path);
    expect(db.query("SELECT untilS FROM dependency_quarantine ORDER BY untilS").all()).toEqual([
      { untilS: 800 },
      { untilS: 900 },
    ]);
  } finally {
    reopened.close();
  }
});

// Kills: a plain INSERT that throws on refill or resets creation time.
test("entry refill keeps creation time while replacing measurements and updating use", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  try {
    const cache = store.dependencyCache;
    cache.recordEntry(tuple, record, 100);
    const replacement = { manifestSha256: "d".repeat(64), bytes: 2048, inodes: 6 };
    cache.recordEntry(tuple, replacement, 120);
    expect(cache.entry(tuple)).toEqual({ manifestSha256: replacement.manifestSha256 });
    using db = new Database(database.path);
    const entries = db.query("SELECT * FROM dependency_entries");
    expect(entries.all()).toEqual([
      { ...tuple, ...replacement, createdAtS: 100, lastUsedAtS: 120 },
    ]);
    cache.touch(tuple, 140);
    expect(entries.all()).toEqual([
      { ...tuple, ...replacement, createdAtS: 100, lastUsedAtS: 140 },
    ]);
    cache.removeEntry(tuple);
    expect(cache.entry(tuple)).toBeUndefined();
    expect(entries.all()).toEqual([]);
  } finally {
    store.close();
  }
});

// Kills: leaking view rows past lease end or publishing views for a terminated lease.
test("dependency views are lease-bound JSON rows removed on detach, release and idle expiry", () => {
  using database = temporaryDatabase();
  let now = 100;
  const store = new LeaseStore(database.path, () => now);
  try {
    const idle = { ...grant, id: "idle", slot: "second", kind: "scratch", idleTtlS: 3 } as const;
    expect(store.acquire(grant, limits).granted).toBe(true);
    expect(store.acquire(idle, limits).granted).toBe(true);
    const cache = store.dependencyCache;
    const members = ["packages/a", "packages/b"];
    const view = { ...tuple, client: grant.client, members };
    using db = new Database(database.path);
    const views = db.query("SELECT * FROM dependency_views");
    cache.setView(grant.id, { ...view, members: [] });
    cache.setView(grant.id, view);
    expect(views.all()).toEqual([{ ...view, leaseId: grant.id, members: JSON.stringify(members) }]);
    cache.setView(grant.id, null);
    expect(views.all()).toEqual([]);

    cache.setView(grant.id, view);
    expect(store.release(grant.id, grant.client).changed).toBe(true);
    expect(views.all()).toEqual([]);
    cache.setView(grant.id, view);
    expect(views.all()).toEqual([]);

    cache.setView(idle.id, view);
    expect(views.all()).toHaveLength(1);
    now += 3;
    expect(store.expireDue().leases).toMatchObject([
      { id: idle.id, state: "expired", reason: "idle" },
    ]);
    expect(views.all()).toEqual([]);
  } finally {
    store.close();
  }
});
