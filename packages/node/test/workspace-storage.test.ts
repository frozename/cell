import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits, stripFixtureV5, temporaryDatabase } from "./fixtures.js";

// Kills: dropping synchronous = FULL after changing the store connection to WAL mode.
test("the store connection uses SQLite FULL synchronization", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.synchronousModeForTest()).toEqual({ synchronous: 2 });
  store.close();
});

// Kills: dropping the CHECK that makes readiness binary.
test("SQLite rejects an otherwise valid workspace row with a nonbinary ready flag", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  using write = new Database(database.path);
  expect(() => write.run("INSERT INTO workspaces VALUES (?, '[]', 2, 2)", [grant.id])).toThrow(
    "CHECK",
  );
  store.close();
});

// Kills: dropping the CHECK that rejects a ready row before its first generation.
test("SQLite rejects readiness at generation zero", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  using write = new Database(database.path);
  expect(() => write.run("INSERT INTO workspaces VALUES (?, '[]', 1, 0)", [grant.id])).toThrow(
    "CHECK",
  );
  store.close();
});

// Kills: retaining workspace rows when a lease is released, expired, or preempted.
test.each(["released", "expired", "preempted"])(
  "the %s transition removes the workspace row",
  async (mode) => {
    using database = temporaryDatabase();
    let now = clock();
    const store = new LeaseStore(database.path, () => now);
    await store.recoverWorkspaces(() => ({}));
    expect(store.acquire(grant, limits).granted).toBe(true);
    store.markWorkspaceUnready(grant.id);
    using read = new Database(database.path);
    const rows = read.query("SELECT leaseId FROM workspaces");
    expect(rows.all()).toEqual([{ leaseId: grant.id }]);
    switch (mode) {
      case "released":
        expect(store.release(grant.id, grant.client).changed).toBe(true);
        break;
      case "expired":
        now = 110;
        expect(store.expireDue().leases.map(({ id }) => id)).toEqual([grant.id]);
        break;
      case "preempted":
        expect(store.preempt(grant.id).changed).toBe(true);
        break;
    }
    expect(rows.all()).toEqual([]);
    store.close();
  },
);

// Kills: leaving a noncascading workspace foreign key when upgrading a persisted v3 database.
test("v3 workspace rows survive migration and cascade when their lease is deleted", async () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  store.close();
  using write = new Database(database.path);
  stripFixtureV5(write);
  write.run(`
    DROP TABLE workspaces;
    CREATE TABLE workspaces (
      leaseId TEXT PRIMARY KEY REFERENCES leases(id),
      manifest TEXT NOT NULL,
      ready INTEGER NOT NULL CHECK (ready IN (0, 1)),
      generation INTEGER NOT NULL CHECK (generation >= ready)
    ) STRICT;
    PRAGMA user_version = 3;
    PRAGMA foreign_keys = ON;
  `);
  write.run("INSERT INTO workspaces VALUES (?, '[]', 1, 1)", [grant.id]);
  const reopened = new LeaseStore(database.path, clock);
  expect(await reopened.recoverWorkspaces(() => ({}))).toEqual(
    new Map([[grant.id, { manifest: [], ready: true }]]),
  );
  write.run("DELETE FROM events WHERE leaseId = ?", [grant.id]);
  write.run("DELETE FROM leases WHERE id = ?", [grant.id]);
  expect(write.query("SELECT id FROM leases").all()).toEqual([]);
  expect(write.query("SELECT * FROM workspaces").all()).toEqual([]);
  reopened.close();
});

// Kills: deleting the workspace row outside the lease transition transaction.
test("an outbox write failure rolls back both release and workspace deletion", async () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  await store.recoverWorkspaces(() => ({}));
  expect(store.acquire(grant, limits).granted).toBe(true);
  const generation = store.markWorkspaceUnready(grant.id);
  using write = new Database(database.path);
  write.run(`
    CREATE TRIGGER reject_release BEFORE INSERT ON events
    WHEN NEW.kind = 'release'
    BEGIN SELECT RAISE(FAIL, 'outbox unavailable'); END
  `);
  expect(() => store.release(grant.id, grant.client)).toThrow("outbox unavailable");
  expect(write.query("SELECT state FROM leases").get()).toEqual({ state: "active" });
  expect(write.query("SELECT leaseId, generation FROM workspaces").get()).toEqual({
    leaseId: grant.id,
    generation,
  });
  store.close();
});
