import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";

function recordExec(store: LeaseStore, id: string, execId: string): boolean {
  return store.activity.admit<string>({
    id,
    client: grant.client,
    execId,
    idleNeutral: true,
    requiresReady: false,
    check: () => undefined,
    conflict: () => false,
  }).ok;
}

function execIdCount(path: string): number {
  using db = new Database(path);
  return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM exec_ids").get()?.n ?? -1;
}

// Kills: writing a renew event when the expiry did not move, or dropping it when it did.
test("renew publishes an event only when the expiry moves", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  expect(store.renew(grant.id, grant.client, 1)).toMatchObject({
    kind: "renewed",
    expiresAtS: 110,
    transitions: [],
  });
  expect(store.renew(grant.id, grant.client, 10)).toMatchObject({ transitions: [] });
  expect(store.renew(grant.id, grant.client, 15)).toMatchObject({
    expiresAtS: 115,
    transitions: [{ kind: "renew", expiresAtS: 115 }],
  });
  expect(store.readEvents(grant.client, 0, 10).map(({ kind }) => kind)).toEqual([
    "acquire",
    "renew",
  ]);
  store.close();
});

// Kills: inserting a row per refusal, coalescing across reasons, coalescing across clients, or
// continuing to coalesce after a lifecycle event for the client.
test("repeated refusals share one event until a lifecycle event follows", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  const first = store.recordRefusal("c", "Draining");
  expect(store.recordRefusal("c", "Draining")).toEqual(first);
  const other = store.recordRefusal("c", "LoadHigh");
  expect(other.id).toBeGreaterThan(first.id);
  expect(store.recordRefusal("c", "Draining")).toEqual(first);
  expect(store.recordRefusal("c", "LoadHigh")).toEqual(other);
  expect(store.recordRefusal("d", "Draining").id).toBeGreaterThan(other.id);
  expect(store.readEvents("c", 0, 10)).toEqual([first, other]);

  expect(store.acquire(grant, limits).granted).toBe(true);
  const after = store.recordRefusal("c", "Draining");
  expect(after.id).toBeGreaterThan(first.id);
  expect(store.recordRefusal("c", "Draining")).toEqual(after);
  expect(store.readEvents("c", 0, 10).map(({ kind }) => kind)).toEqual([
    "refuse",
    "refuse",
    "acquire",
    "refuse",
  ]);
  store.close();
});

// Kills: keeping exec ids after release or expiry, or deleting another lease's ids.
test("ending a lease removes its exec ids and no others", () => {
  using database = temporaryDatabase();
  let now = 100;
  const store = new LeaseStore(database.path, () => now);
  const second = { ...grant, id: "b", slot: "t" };
  expect(store.acquire(grant, limits).granted).toBe(true);
  expect(store.acquire(second, limits).granted).toBe(true);
  expect(recordExec(store, "a", "e1")).toBe(true);
  expect(recordExec(store, "a", "e1")).toBe(false);
  expect(recordExec(store, "a", "e2")).toBe(true);
  expect(recordExec(store, "b", "e1")).toBe(true);
  expect(execIdCount(database.path)).toBe(3);
  expect(store.release("a", grant.client).changed).toBe(true);
  expect(execIdCount(database.path)).toBe(1);
  now = 111;
  store.expireDue();
  expect(execIdCount(database.path)).toBe(0);
  store.close();
});

// Kills: skipping the start-up purge of exec ids left by already-ended leases, or purging active ones.
test("opening the store drops exec ids of ended leases only", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  expect(store.acquire(grant, limits).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "b", slot: "t" }, limits).granted).toBe(true);
  expect(recordExec(store, "b", "live")).toBe(true);
  expect(store.release("a", grant.client).changed).toBe(true);
  store.close();
  using db = new Database(database.path);
  db.run("INSERT INTO exec_ids (leaseId, execId) VALUES ('a', 'stale')");
  expect(execIdCount(database.path)).toBe(2);
  new LeaseStore(database.path, clock).close();
  expect(db.query("SELECT leaseId, execId FROM exec_ids").all()).toEqual([
    { leaseId: "b", execId: "live" },
  ]);
});

// Kills: ending a client's refusal coalescing on another client's lifecycle event.
test("another client's lifecycle event does not end a client's refusal coalescing", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  const other = `${grant.client}-other`;
  const first = store.recordRefusal(other, "Draining");
  expect(store.acquire(grant, limits).granted).toBe(true);
  expect(store.recordRefusal(other, "Draining")).toEqual(first);
  expect(store.readEvents(other, 0, 10)).toEqual([first]);
  store.close();
});
