import { readEnv } from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type ControlEvent, createNodeService, type NodeService } from "../src/index.js";
import { hasLeaseSchema } from "../src/lease-state-probe.js";
import { openLeaseDatabase } from "../src/lease-store-open.js";
import { LeaseStore } from "../src/lease-store.js";
import { resolveLeaseRetentionDays, RETENTION_EVENT_PAGE } from "../src/retention.js";
import { collectWorkspaces } from "../src/workspace-gc.js";
import { CREATE_RECLAIM_PROOF_TABLE } from "../src/workspace-reclaim-proof.js";
import { grant, limits, temporaryDatabase } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";
import { fixture, receipt, zero } from "./workspace-gc-fixture.js";

const day = 86_400;
const expiredWindow = 100 + day + 1;

function seed(path: string, artifactProven = true): void {
  const store = new LeaseStore(path, () => 100);
  try {
    expect(store.acquire(grant, limits).granted).toBe(true);
    store.workspaceGc.setOwned(grant.id, true);
    expect(store.release(grant.id, grant.client).changed).toBe(true);
    expect(store.markCleaned(grant.id).changed).toBe(true);
    const scope = { client: grant.client, retainS: 0 };
    store.workspaceGc.claimRetained(scope, undefined);
    store.workspaceGc.prepareRemoval(grant.id, scope, {
      usage: { bytes: 8, inodes: 1 },
    });
    expect(store.workspaceGc.finishRemoval(grant.id)).toBeDefined();
  } finally {
    store.close();
  }
  if (artifactProven) {
    using db = new Database(path);
    db.run(CREATE_RECLAIM_PROOF_TABLE);
    db.run("INSERT INTO workspace_reclaim_proof (leaseId, atS) VALUES (?, 100)", [grant.id]);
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
  expect(readEnv("CELL_ROOT", { CELL_ROOT: "" })).toBeUndefined();
  const env = { CELL_LEASE_RETENTION_DAYS: "30" };
  expect(resolveLeaseRetentionDays(undefined, env)).toBe(30);
  expect(resolveLeaseRetentionDays(7, env)).toBe(7);
  for (const value of ["", "0", "-1", "1.5", "abc", "1e2", "9007199254740992"]) {
    expect(() =>
      resolveLeaseRetentionDays(undefined, { CELL_LEASE_RETENTION_DAYS: value }),
    ).toThrow(TypeError);
  }
});

// Kills: changing the schema version, adding indexes, or pruning with retention off.
test("lifecycle retention defaults off", async () => {
  using file = temporaryDatabase();
  seed(file.path, false);
  using db = new Database(file.path);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
  const schemaCookie = db.query("PRAGMA schema_version").get();
  const schema = (): string =>
    JSON.stringify(db.query("SELECT * FROM sqlite_schema ORDER BY name").all());
  const before = rows(db);
  const beforeSchema = schema();
  const service = await open(file.path, expiredWindow);
  try {
    await service.control.sweep();
    expect(rows(db)).toEqual(before);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    expect(schema()).toBe(beforeSchema);
    expect(db.query("PRAGMA schema_version").get()).toEqual(schemaCookie);
    using reopened = openLeaseDatabase(file.path);
    expect(hasLeaseSchema(reopened)).toBe(true);
  } finally {
    await service.close();
  }
});

// Kills: deleting fresh events from a reclaimed lease or deleting a lease still referenced by events.
test("the first fresh event pins the suffix even on a reclaimed lease", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  db.run("UPDATE events SET atS = ? WHERE kind = 'cleaned'", [expiredWindow]);
  const service = await open(file.path, expiredWindow, 1);
  try {
    await service.control.sweep();
    expect(rows(db)).toEqual({
      leases: [{ id: grant.id }],
      events: [{ kind: "cleaned" }, { kind: "reap" }],
      gc: [{ state: "reaped" }],
    });
    using reopened = openLeaseDatabase(file.path);
    expect(hasLeaseSchema(reopened)).toBe(true);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    await service.close();
  }
});

// Kills: using event time as the lease cutoff, dropping refusals, or pruning a lease at the exact cutoff.
test("a lease at the cutoff pins even older events in the suffix", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  db.run("UPDATE events SET atS = 99 WHERE kind = 'acquire'");
  db.run(
    "INSERT INTO events (client, kind, atS, reason, cursor) VALUES ('c', 'refuse', 99, 'Draining', 'refusal')",
  );
  const service = await open(file.path, 100 + day, 1);
  try {
    await service.control.sweep();
    expect(rows(db).events).toEqual(
      ["acquire", "release", "cleaned", "reap", "refuse"].map((kind) => ({ kind })),
    );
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
    expect(rows(db)).toEqual(before);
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
    expect(await collectWorkspaces({ ...gc.options, reclaimProofs: true })).toEqual({
      removed: 1,
      bytes: 8,
      inodes: 1,
    });
    await service.control.sweep();
    expect(rows(db).events).toEqual([{ kind: "reap" }]);
    expect(rows(db).leases).toEqual([{ id: grant.id }]);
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
  db.run(`WITH RECURSIVE n(i) AS (SELECT 5 UNION ALL SELECT i + 1 FROM n WHERE i < 130)
    INSERT INTO events (leaseId, client, kind, atS, cursor)
    SELECT 'a', 'c', 'release', 100, 'example_' || i FROM n;
    CREATE TRIGGER stop_second_batch BEFORE DELETE ON events WHEN OLD.id = 65
    BEGIN SELECT RAISE(ABORT, 'second batch'); END;`);
  const service = await open(file.path, expiredWindow, 1);
  let error: unknown;
  try {
    await service.control.sweep();
  } catch (caught) {
    error = caught;
  } finally {
    await service.close();
  }
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: "second batch" });
  expect(rows(db).events).toHaveLength(66);
  expect(receipt(db, grant.id)).toMatchObject({ state: "reaped" });
});

function proofs(db: Database): unknown[] {
  return db.query("SELECT leaseId FROM workspace_reclaim_proof ORDER BY leaseId").all();
}

// Kills: trusting an absent-tree receipt while a non-tree artifact remains, removing the
// foreign tree, or turning its measurement-only receipt into a reap.
test.each(["stage residue", "publish marker", "slot binding"])(
  "an absent tree with %s keeps its lease and events until the artifact sweep succeeds",
  async (retained) => {
    using gc = fixture();
    gc.acquire(grant.id);
    gc.release(grant.id);
    gc.advance(day + 1);
    const artifacts = new Set([retained]);
    const sweeps: string[] = [];
    const removals: string[] = [];
    const collect = (): ReturnType<typeof collectWorkspaces> =>
      collectWorkspaces({
        ...gc.options,
        reclaimProofs: true,
        resolveBackend: () => ({
          measureWorkspaceTree: gc.backend.measureWorkspaceTree,
          removeWorkspaceTree: (id: string): Promise<void> => {
            removals.push(id);
            return Promise.resolve();
          },
          proveWorkspaceReclaim: (id: string): Promise<void> => {
            sweeps.push(id);
            if (artifacts.has(retained)) return Promise.reject(new Error("artifact remains"));
            return Promise.resolve();
          },
        }),
      });
    expect(await collect()).toEqual(zero);
    using db = new Database(gc.path);
    expect(receipt(db, grant.id)).toEqual({ state: "absent", bytes: null, inodes: null });
    expect(removals).toEqual([]);
    expect(sweeps).toEqual([grant.id]);
    expect(proofs(db)).toEqual([]);
    const before = rows(db);
    const service = await open(gc.path, gc.now, 1);
    try {
      await service.control.sweep();
      expect(artifacts.has(retained)).toBe(true);
      expect(rows(db)).toEqual(before);
      artifacts.clear();
      expect(await collect()).toEqual(zero);
      expect(sweeps).toEqual([grant.id, grant.id]);
      expect(proofs(db)).toEqual([{ leaseId: grant.id }]);
      expect(removals).toEqual([]);
      await service.control.sweep();
      expect(rows(db)).toEqual({ leases: [], events: [], gc: [] });
    } finally {
      await service.close();
    }
  },
);

// Kills: leaving an ended, modern, never-owned lease outside artifact proof, counting its
// proof as a removed tree, applying tree-retention delay to a lease with no tree, or
// creating a workspace receipt for a tree it never owned.
test("a never-provisioned lease is verified empty and stops pinning retention", async () => {
  using gc = fixture();
  gc.acquireUnprovisioned(grant.id);
  gc.release(grant.id);
  expect(await collectWorkspaces({ ...gc.options, reclaimProofs: true })).toEqual(zero);
  using db = new Database(gc.path);
  expect(gc.measurements).toEqual([]);
  expect(gc.removals).toEqual([]);
  expect(gc.sweeps).toEqual([grant.id]);
  expect(receipt(db, grant.id)).toBeNull();
  expect(proofs(db)).toEqual([{ leaseId: grant.id }]);
  const service = await open(gc.path, gc.now + 2 * day, 1);
  try {
    await service.control.sweep();
    expect(rows(db)).toEqual({ leases: [], events: [], gc: [] });
  } finally {
    await service.close();
  }
});

// Kills: recording reclaim proof while a slot binding still positively remains, or deleting
// the unowned tree that binding points at to make the proof succeed.
test("a remaining slot binding keeps artifact proof unwritten without tree removal", async () => {
  using gc = fixture();
  gc.acquireUnprovisioned(grant.id);
  gc.release(grant.id);
  const bound = new Set([grant.id]);
  const proofAttempts: string[] = [];
  const backend = {
    measureWorkspaceTree: gc.backend.measureWorkspaceTree,
    removeWorkspaceTree: gc.backend.removeWorkspaceTree,
    proveWorkspaceReclaim(id: string): Promise<void> {
      proofAttempts.push(id);
      return bound.has(id) ? Promise.reject(new Error("slot binding remains")) : Promise.resolve();
    },
  };
  const collect = (): ReturnType<typeof collectWorkspaces> =>
    collectWorkspaces({
      ...gc.options,
      reclaimProofs: true,
      resolveBackend: () => backend,
    });
  expect(await collect()).toEqual(zero);
  using db = new Database(gc.path);
  expect(proofAttempts).toEqual([grant.id]);
  expect(proofs(db)).toEqual([]);
  expect(gc.removals).toEqual([]);
  bound.clear();
  expect(await collect()).toEqual(zero);
  expect(proofAttempts).toEqual([grant.id, grant.id]);
  expect(proofs(db)).toEqual([{ leaseId: grant.id }]);
  expect(gc.removals).toEqual([]);
});

// Kills: treating a measurement-only absent receipt as artifact proof, measuring or removing
// again, or upgrading the receipt instead of recording the proof separately.
test("a measurement-only absent receipt gains separate artifact proof before retention", async () => {
  using gc = fixture();
  gc.acquire(grant.id);
  gc.release(grant.id);
  gc.advance(day + 1);
  using db = new Database(gc.path);
  db.run("INSERT INTO workspace_gc (leaseId, state, atS) VALUES ('a', 'absent', 100)");
  expect(await collectWorkspaces({ ...gc.options, reclaimProofs: true })).toEqual(zero);
  expect(gc.measurements).toEqual([]);
  expect(gc.removals).toEqual([]);
  expect(gc.sweeps).toEqual([grant.id]);
  expect(receipt(db, grant.id)).toEqual({ state: "absent", bytes: null, inodes: null });
  expect(proofs(db)).toEqual([{ leaseId: grant.id }]);
  const service = await open(gc.path, gc.now + 2 * day, 1);
  try {
    await service.control.sweep();
    expect(rows(db)).toEqual({ leases: [], events: [], gc: [] });
  } finally {
    await service.close();
  }
});

// Kills: trusting a legacy reaped receipt without an all-slot artifact sweep, or repeating
// the sweep once the separate proof is durable.
test("a legacy reaped receipt gains all-slot artifact proof before retention", async () => {
  using gc = fixture();
  gc.acquire(grant.id);
  gc.release(grant.id);
  gc.advance(day + 1);
  using db = new Database(gc.path);
  db.run(
    "INSERT INTO workspace_gc (leaseId, state, bytes, inodes, atS) VALUES ('a', 'reaped', 8, 1, 100)",
  );
  const options = { ...gc.options, reclaimProofs: true };
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(gc.measurements).toEqual([]);
  expect(gc.removals).toEqual([]);
  expect(gc.sweeps).toEqual([grant.id]);
  expect(proofs(db)).toEqual([{ leaseId: grant.id }]);
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(gc.sweeps).toEqual([grant.id]);
  const service = await open(gc.path, gc.now + 2 * day, 1);
  try {
    await service.control.sweep();
    expect(rows(db)).toEqual({ leases: [], events: [], gc: [] });
  } finally {
    await service.close();
  }
});

// Kills: treating tree removal itself as all-slot artifact proof, or completing the
// dedicated proof operation without making that proof durable.
test("a successful tree removal gains proof through the dedicated sweep", async () => {
  using gc = fixture();
  gc.acquire(grant.id);
  gc.trees.set(grant.id, { bytes: 8, inodes: 1 });
  gc.release(grant.id);
  gc.advance(day + 1);
  expect(await collectWorkspaces({ ...gc.options, reclaimProofs: true })).toEqual({
    removed: 1,
    bytes: 8,
    inodes: 1,
  });
  using db = new Database(gc.path);
  expect(gc.removals).toEqual([grant.id]);
  expect(gc.sweeps).toEqual([grant.id]);
  expect(proofs(db)).toEqual([{ leaseId: grant.id }]);
});

function insertRefusal(db: Database, client: string, cursor: string, atS: number): void {
  db.run(
    "INSERT INTO events (client, kind, atS, reason, cursor) VALUES (?, 'refuse', ?, 'Draining', ?)",
    [client, atS, cursor],
  );
}

async function streamEvents(
  service: NodeService,
  config: ReturnType<typeof configure>,
): Promise<AsyncIterator<ControlEvent, void, unknown>> {
  const { now } = config.base.state;
  const reply = await service.control.events({
    ...config.base.auth({}, { client: grant.client, iat: now, exp: now + 900 }),
    signal: new AbortController().signal,
  });
  if (!reply.ok) throw new Error("Missing stream");
  return reply.data[Symbol.asyncIterator]();
}

// Kills: using the global event floor for a cursorless subscriber, so another client's pruned
// events terminate a stream that missed nothing visible to its own client.
test("another client's pruned events do not overtake an idle tail subscription", async () => {
  using file = temporaryDatabase();
  const config = configure(file.path);
  const service = await createNodeService({ ...config.deps, leaseRetentionDays: 1 });
  try {
    using db = new Database(file.path);
    const stream = await streamEvents(service, config);
    const pending = stream.next();
    insertRefusal(db, "other", "other-old", -90_000);
    await service.control.sweep();
    insertRefusal(db, grant.client, "visible-fresh", 100);
    expect(await pending).toMatchObject({ value: { id: "visible-fresh" } });
    const closed = stream.return?.();
    if (closed !== undefined) await closed;
  } finally {
    await service.close();
  }
});

// Kills: accepting a cursorless tail position after an event visible to its own client and
// later than that position was pruned.
test("a tail subscription fails when its own client's event is pruned after its position", async () => {
  using file = temporaryDatabase();
  const config = configure(file.path);
  const service = await createNodeService({ ...config.deps, leaseRetentionDays: 1 });
  try {
    using db = new Database(file.path);
    const stream = await streamEvents(service, config);
    const pending = stream.next();
    insertRefusal(db, grant.client, "own-old", -90_000);
    await service.control.sweep();
    const error: unknown = await pending.catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "BAD_REQUEST", message: "Bad request" });
    expect(await stream.next()).toMatchObject({ done: true });
  } finally {
    await service.close();
  }
});

// Kills: switching a cursorless stream to exact-row validation after it advances, so pruning
// an internal row plus only another client's later event ends it although nothing visible was missed.
test("a tail subscription keeps floor validation after advancing past an internal row", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  const config = configure(file.path);
  config.base.state.now = expiredWindow;
  const service = await createNodeService({
    ...config.deps,
    leaseRetentionDays: 1,
    pollMs: 1,
  });
  try {
    const stream = await streamEvents(service, config);
    const first = stream.next();
    db.run(
      "INSERT INTO events (leaseId, client, kind, atS, cursor) VALUES (?, ?, 'cleaned', ?, ?)",
      [grant.id, grant.client, expiredWindow, "internal-advance"],
    );
    insertRefusal(db, grant.client, "visible-advance", expiredWindow);
    expect(await first).toMatchObject({ value: { id: "visible-advance" } });
    db.run("UPDATE leases SET endedAtS = ? WHERE id = ?", [-100_000, grant.id]);
    db.run("UPDATE events SET atS = ?", [-100_000]);
    insertRefusal(db, "other", "other-old", -100_000);
    await service.control.sweep();
    expect(rows(db).events).toEqual([]);
    const pending = stream.next();
    insertRefusal(db, grant.client, "visible-fresh", expiredWindow);
    const result = await pending.then((value) => value).catch((error: unknown) => error);
    expect(result).toMatchObject({ value: { id: "visible-fresh" } });
    const closed = stream.return?.();
    if (closed !== undefined) await closed;
  } finally {
    await service.close();
  }
});

// Kills: wrapping the independent one-time retention object builds in a single write transaction.
test("retention object builds commit independently", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  db.run("CREATE TABLE events_by_lease (conflict TEXT)");
  const service = await open(file.path, expiredWindow, 1);
  let error: unknown;
  try {
    await service.control.sweep();
  } catch (caught) {
    error = caught;
  } finally {
    await service.close();
  }
  expect(error).toBeInstanceOf(Error);
  expect(
    db
      .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'event_cursor_floor'")
      .get(),
  ).not.toBeNull();
});

function eventCursor(db: Database, id: number): string {
  const row = db
    .query<{ cursor: string }, [number]>("SELECT cursor FROM events WHERE id = ?")
    .get(id);
  if (row === null) throw new Error("Missing event");
  return row.cursor;
}

function subscribe(
  service: NodeService,
  config: ReturnType<typeof configure>,
  lastEventId?: string,
): ReturnType<NodeService["control"]["events"]> {
  const { now } = config.base.state;
  return service.control.events({
    ...config.base.auth(lastEventId === undefined ? {} : { lastEventId }, {
      client: grant.client,
      iat: now,
      exp: now + 100,
    }),
    signal: new AbortController().signal,
  });
}

// Kills: pruning past an older active lease's valid cursor while an open stream is between pages.
test("an active lease pins later ended-lease events for gap-free replay", async () => {
  using file = temporaryDatabase();
  const writer = new LeaseStore(file.path, () => 100);
  expect(
    writer.acquire(
      { ...grant, id: "active", slot: "other", ttlS: 2 * day, maxTtlS: 2 * day },
      limits,
    ).granted,
  ).toBe(true);
  writer.bindExecVerbs("active", ["hello"]);
  writer.close();
  seed(file.path);
  using db = new Database(file.path);
  db.run(
    "UPDATE leases SET flavour = 'linux-container', effectivePriority = 0, preemptible = 0 WHERE id = 'active'",
  );
  db.run("INSERT INTO workspaces VALUES ('active', '[]', 1, 1)");
  const config = configure(file.path);
  config.deps.liveLeaseIds = (): ReadonlySet<string> => new Set(["active"]);
  config.base.state.now = expiredWindow - 1;
  const service = await createNodeService({
    ...config.deps,
    leaseRetentionDays: 1,
    eventPageSize: 1,
  });
  try {
    const first = eventCursor(db, 1);
    const reply = await subscribe(service, config, first);
    if (!reply.ok) throw new Error("Missing stream");
    const stream = reply.data[Symbol.asyncIterator]();
    expect(await stream.next()).toMatchObject({
      value: { data: { type: "acquire", leaseId: grant.id } },
    });
    config.base.state.now = expiredWindow;
    await service.control.sweep();
    expect(await subscribe(service, config, first)).toMatchObject({ ok: true });
    expect(rows(db).events).toHaveLength(5);
    expect(await stream.next()).toMatchObject({
      value: { data: { type: "release", leaseId: grant.id } },
    });
    await stream.return?.();
  } finally {
    await service.close();
  }
});

// Kills: silently skipping unread history when pruning overtakes a stream between pages.
test("an overtaken live stream terminates with BAD_REQUEST", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  const config = configure(file.path);
  config.base.state.now = expiredWindow - 1;
  const service = await createNodeService({
    ...config.deps,
    leaseRetentionDays: 1,
    eventPageSize: 1,
  });
  try {
    const reply = await subscribe(service, config, eventCursor(db, 1));
    if (!reply.ok) throw new Error("Missing stream");
    const stream = reply.data[Symbol.asyncIterator]();
    expect(await stream.next()).toMatchObject({ value: { data: { type: "release" } } });
    config.base.state.now = expiredWindow;
    await service.control.sweep();
    const fresh = await subscribe(service, config);
    if (!fresh.ok) throw new Error("Missing stream");
    db.run(
      "INSERT INTO events (client, kind, atS, reason, cursor) VALUES ('c', 'refuse', ?, 'Draining', 'fresh')",
      [expiredWindow],
    );
    const live = fresh.data[Symbol.asyncIterator]();
    expect(await live.next()).toMatchObject({ value: { id: "fresh" } });
    await live.return?.();
    const error: unknown = await stream.next().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "BAD_REQUEST", message: "Bad request" });
    expect(await stream.next()).toMatchObject({ done: true });
  } finally {
    await service.close();
  }
});

function appendOldEvents(db: Database, count: number): void {
  db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO events (leaseId, client, kind, atS, cursor)
    SELECT 'a', 'c', 'release', 100, 'example_' || i FROM n`,
    [count],
  );
}

// Kills: unbounded startup or sweep passes, lost progress across sweeps, or chasing appends beyond the high-water mark.
test("retention bounds each invocation and leaves concurrent appends for a later sweep", async () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  appendOldEvents(db, 1024);
  let service = await open(file.path, expiredWindow, 1);
  try {
    expect(rows(db).events).toHaveLength(1028);
    await service.control.sweep();
    expect(rows(db).events).toHaveLength(772);
    await service.close();
    service = await open(file.path, expiredWindow, 1);
    expect(rows(db).events).toHaveLength(516);
    for (let pass = 0; pass < 16 && rows(db).events.length > 128; pass++)
      await service.control.sweep();
    // Leave more than one page so the append is visible before the invocation ends.
    appendOldEvents(db, 64);
    db.run(`CREATE TRIGGER append_on_prune AFTER DELETE ON events WHEN OLD.cursor = 'example_1024'
      BEGIN INSERT INTO events (leaseId, client, kind, atS, cursor) VALUES ('a', 'c', 'release', 100, 'appended'); END;`);
    await service.control.sweep();
    expect(rows(db).events).toEqual([{ kind: "release" }]);
    expect(rows(db).leases).toEqual([{ id: grant.id }]);
    await service.control.sweep();
    expect(rows(db)).toEqual({ leases: [], events: [], gc: [] });
  } finally {
    await service.close();
  }
});

// Kills: scanning by age or sorting a backlog under the write lock instead of seeking by primary key.
test("retention pages are bounded primary-key range scans", () => {
  using file = temporaryDatabase();
  seed(file.path);
  using db = new Database(file.path);
  const plan = db
    .query<{ detail: string }, [number, number, number]>(
      `EXPLAIN QUERY PLAN ${RETENTION_EVENT_PAGE}`,
    )
    .all(10, 900, 64);
  expect(plan.map(({ detail }) => detail)).toEqual([
    "SEARCH events USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)",
  ]);
});

// Kills: treating a reaped quarantine receipt as per-slot artifact proof, or requiring the
// lease-name remainder's measurement-only receipt to become a reap before retention.
test("reaped quarantine with an absent remainder needs separate artifact proof", async () => {
  using file = temporaryDatabase();
  seed(file.path, false);
  using db = new Database(file.path);
  db.run("UPDATE leases SET movedTo = '.quarantine', tainted = 1");
  db.run("INSERT INTO workspace_remainder (leaseId, state, atS) VALUES ('a', 'absent', 100)");
  const service = await open(file.path, expiredWindow, 1);
  try {
    await service.control.sweep();
    expect(rows(db).leases).toEqual([{ id: grant.id }]);
    expect(rows(db).events).toHaveLength(4);
    db.run("INSERT INTO workspace_reclaim_proof (leaseId, atS) VALUES ('a', 100)");
    await service.control.sweep();
    expect(rows(db)).toEqual({ leases: [], events: [], gc: [] });
  } finally {
    await service.close();
  }
});
