import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { createNodeService, type NodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { resolveLeaseRetentionDays } from "../src/retention.js";
import { collectWorkspaces } from "../src/workspace-gc.js";
import { grant, limits, temporaryDatabase } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";
import { fixture, receipt } from "./workspace-gc-fixture.js";

const day = 86_400;
const expiredWindow = 100 + day + 1;

function seed(path: string): void {
  const store = new LeaseStore(path, () => 100);
  try {
    expect(store.acquire(grant, limits).granted).toBe(true);
    store.workspaceGc.setOwned(grant.id, true);
    expect(store.release(grant.id, grant.client).changed).toBe(true);
    expect(store.markCleaned(grant.id).changed).toBe(true);
    const scope = { client: grant.client, retainS: 0 };
    store.workspaceGc.claimRetained(scope, undefined);
    store.workspaceGc.prepareRemoval(grant.id, scope, { usage: undefined });
  } finally {
    store.close();
  }
}

function rows(db: Database): { leases: unknown[]; events: unknown[]; gc: unknown[] } {
  return {
    leases: db.query("SELECT id FROM leases").all(),
    events: db.query("SELECT kind FROM events ORDER BY id").all(),
    gc: db.query("SELECT state FROM workspace_gc").all(),
  };
}

function open(path: string, now: number, days?: number): Promise<NodeService> {
  const config = configure(path);
  const deps = days === undefined ? config.deps : { ...config.deps, leaseRetentionDays: days };
  config.base.state.now = now;
  return createNodeService(deps);
}

// Kills: ignoring env opt-in, silently accepting invalid values, or ignoring the embedder override.
test("lease retention days are opt-in and require a positive integer", () => {
  expect(resolveLeaseRetentionDays(undefined, {})).toBeUndefined();
  const env = { CELL_LEASE_RETENTION_DAYS: "30" };
  expect(resolveLeaseRetentionDays(undefined, env)).toBe(30);
  expect(resolveLeaseRetentionDays(7, env)).toBe(7);
  for (const value of ["0", "-1", "1.5", "abc", "1e2", "9007199254740992"]) {
    expect(() =>
      resolveLeaseRetentionDays(undefined, { CELL_LEASE_RETENTION_DAYS: value }),
    ).toThrow(TypeError);
  }
});

// Kills: pruning on startup or sweep without operator opt-in.
test("lifecycle retention defaults off", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  const before = rows(db);
  const service = await open(file.path, expiredWindow);
  try {
    await service.control.sweep();
    expect(rows(db)).toEqual(before);
  } finally {
    await service.close();
  }
});

// Kills: omitting the startup pass, retaining old ended leases, or leaving their events or receipts behind.
test("startup removes old ended leases, all their events and terminal receipts", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  db.run("UPDATE events SET atS = ? WHERE kind = 'cleaned'", [expiredWindow]);
  const service = await open(file.path, expiredWindow, 1);
  try {
    expect(rows(db)).toEqual({ leases: [], events: [], gc: [] });
    expect(db.query("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get()).toEqual({
      seq: 3,
    });
  } finally {
    await service.close();
  }
});

// Kills: using event time as the lease cutoff, dropping refusals, or pruning a lease at the exact cutoff.
test("only old events are pruned from a lease still inside the window", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  db.run("UPDATE events SET atS = 99 WHERE kind = 'acquire'");
  db.run(
    "INSERT INTO events (client, kind, atS, reason, cursor) VALUES ('c', 'refuse', 99, 'Draining', 'refusal')",
  );
  const service = await open(file.path, 100 + day, 1);
  try {
    expect(rows(db)).toEqual({
      leases: [{ id: grant.id }],
      events: [{ kind: "release" }, { kind: "cleaned" }, { kind: "refuse" }],
      gc: [{ state: "absent" }],
    });
  } finally {
    await service.close();
  }
});

// Kills: pruning active history by its event age.
test("an old active lease keeps its events", async () => {
  using file = temporaryDatabase();
  const config = configure(file.path);
  const store = new LeaseStore(file.path, () => 100);
  expect(store.acquire({ ...grant, ttlS: 2 * day, maxTtlS: 2 * day }, limits).granted).toBe(true);
  store.bindExecVerbs(grant.id, ["hello"]);
  using persisted = new Database(file.path);
  persisted.run(
    "UPDATE leases SET flavour = 'linux-container', effectivePriority = 0, preemptible = 0",
  );
  persisted.run("INSERT INTO workspaces VALUES ('a', '[]', 1, 1)");
  store.close();
  config.base.state.now = expiredWindow;
  config.deps.liveLeaseIds = (): ReadonlySet<string> => new Set([grant.id]);
  const deps = { ...config.deps, leaseRetentionDays: 1 };
  const service = await createNodeService(deps);
  try {
    using db = new Database(file.path);
    expect(rows(db)).toEqual({ leases: [{ id: grant.id }], events: [{ kind: "acquire" }], gc: [] });
  } finally {
    await service.close();
  }
});

// Kills: treating a missing workspace receipt as proof of reclamation, or pruning during unit cleanup.
test("unproven reclamation keeps the lease and pending cleanup also keeps its events", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  db.run("DELETE FROM workspace_gc; UPDATE leases SET cleanupPending = 1");
  const before = rows(db);
  const config = configure(file.path);
  config.base.state.now = expiredWindow;
  config.deps.liveLeaseIds = (): ReadonlySet<string> => new Set([grant.id]);
  const service = await createNodeService({ ...config.deps, leaseRetentionDays: 1 });
  try {
    expect(rows(db)).toEqual(before);
    db.run("UPDATE leases SET cleanupPending = 0");
    await service.control.sweep();
    expect(rows(db)).toEqual({ leases: [{ id: grant.id }], events: [], gc: [] });
  } finally {
    await service.close();
  }
});

// Kills: pruning pending GC claims or dropping the lease before GC can reclaim its tree.
test("periodic retention waits for workspace GC to finish", async () => {
  using gc = fixture();
  gc.acquire(grant.id);
  gc.trees.set(grant.id, { bytes: 8, inodes: 1 });
  gc.release(grant.id);
  gc.advance(day + 1);
  gc.store.workspaceGc.claimRetained({ client: gc.options.client, retainS: 0 }, undefined);
  const service = await open(gc.path, gc.now, 1);
  try {
    using db = new Database(gc.path);
    expect(receipt(db, grant.id)).toMatchObject({ state: "claimed" });
    expect(rows(db).leases).toEqual([{ id: grant.id }]);
    expect(gc.trees.has(grant.id)).toBe(true);
    expect(await collectWorkspaces(gc.options)).toEqual({ removed: 1, bytes: 8, inodes: 1 });
    await service.control.sweep();
    expect(rows(db)).toEqual({ leases: [], events: [], gc: [] });
  } finally {
    await service.close();
  }
});

// Kills: treating a pruned cursor like no cursor, or failing to delete the event at a periodic sweep.
test("a cursor retained at startup becomes BAD_REQUEST after pruning", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  const event = db
    .query<{ cursor: string }, []>("SELECT cursor FROM events ORDER BY id LIMIT 1")
    .get();
  if (event === null) throw new Error("Missing seed event");
  const config = configure(file.path);
  const deps = { ...config.deps, leaseRetentionDays: 1 };
  const service = await createNodeService(deps);
  try {
    const subscribe = (): ReturnType<NodeService["control"]["events"]> =>
      service.control.events({
        ...config.base.auth(
          { lastEventId: event.cursor },
          { client: grant.client, iat: config.base.state.now, exp: config.base.state.now + 100 },
        ),
        signal: new AbortController().signal,
      });
    expect(await subscribe()).toMatchObject({ ok: true });
    config.base.state.now = expiredWindow;
    await service.control.sweep();
    expect(await subscribe()).toEqual({
      ok: false,
      error: { code: "BAD_REQUEST", message: "Bad request" },
    });
  } finally {
    await service.close();
  }
});

// Kills: deleting a large event history in a single transaction instead of committing bounded batches.
test("an oversized lease history commits one batch before the next batch fails", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  db.run(`WITH RECURSIVE n(i) AS (SELECT 4 UNION ALL SELECT i + 1 FROM n WHERE i < 130)
    INSERT INTO events (leaseId, client, kind, atS, cursor)
    SELECT 'a', 'c', 'release', 100, 'example_' || i FROM n;
    CREATE TRIGGER stop_second_batch BEFORE DELETE ON events WHEN OLD.id = 65
    BEGIN SELECT RAISE(ABORT, 'second batch'); END;`);
  let error: unknown;
  try {
    const service = await open(file.path, expiredWindow, 1);
    await service.close();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: "second batch" });
  expect(rows(db).events).toHaveLength(66);
  expect(receipt(db, grant.id)).toMatchObject({ state: "absent" });
});
