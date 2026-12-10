import type { IsolationBackend, WorkspaceTreeUsage } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { LeaseEvent } from "../src/lease-schema.js";
import type { CollectWorkspacesOptions } from "../src/workspace-gc.js";

import { LeaseStore } from "../src/lease-store.js";
import { collectUnderPressure, collectWorkspaces, createGcHandler } from "../src/workspace-gc.js";
import { claims, encode, exchange, lease, line, token } from "./data-plane-fixtures.js";
import { grant, limits, stripFixtureV5, temporaryDatabase } from "./fixtures.js";

const zero = { removed: 0, bytes: 0, inodes: 0 };
const usage = { bytes: 2048, inodes: 3 };
const one = { removed: 1, ...usage };
const policy = { retainS: 10, minRetainS: 3 };
const client = claims.client;

type Backend = Required<Pick<IsolationBackend, "measureWorkspaceTree" | "removeWorkspaceTree">>;
type GcFixture = Disposable & {
  readonly path: string;
  readonly store: LeaseStore;
  readonly options: CollectWorkspacesOptions;
  readonly trees: Map<string, WorkspaceTreeUsage>;
  readonly measurements: string[];
  readonly removals: string[];
  readonly backend: Backend;
  readonly now: number;
  advance(seconds: number): void;
  restart(): void;
  acquire(id: string, owner?: string, ttlS?: number): void;
  release(id: string, owner?: string): void;
  reap(owner?: string): LeaseEvent[];
};

function fixture(): GcFixture {
  const database = temporaryDatabase();
  let now = 100;
  let store = new LeaseStore(database.path, () => now);
  const trees = new Map<string, WorkspaceTreeUsage>();
  const measurements: string[] = [];
  const removals: string[] = [];
  const backend = {
    measureWorkspaceTree(id: string): Promise<WorkspaceTreeUsage | undefined> {
      measurements.push(id);
      return Promise.resolve(trees.get(id));
    },
    removeWorkspaceTree(id: string): Promise<void> {
      removals.push(id);
      trees.delete(id);
      return Promise.resolve();
    },
  };
  return {
    path: database.path,
    get store(): LeaseStore {
      return store;
    },
    get options(): CollectWorkspacesOptions {
      return {
        store,
        resolveBackend: () => backend,
        policy,
        client,
        signal: new AbortController().signal,
      };
    },
    trees,
    measurements,
    removals,
    backend,
    advance(seconds: number): void {
      now += seconds;
    },
    get now(): number {
      return now;
    },
    restart(): void {
      store.close();
      store = new LeaseStore(database.path, () => now);
    },
    acquire(id: string, owner = client, ttlS = 20): void {
      expect(
        store.acquire(
          { ...grant, ttlS, id, client: owner, slot: id },
          {
            ...limits,
            slots: 500,
            cpuQuotaPct: 50_000,
            memGiB: 1_500,
          },
        ).granted,
      ).toBe(true);
    },
    release(id: string, owner = client): void {
      expect(store.release(id, owner).changed).toBe(true);
      expect(store.markCleaned(id).changed).toBe(true);
    },
    reap(owner = client): LeaseEvent[] {
      return store.readEvents(owner, 0, 5000).filter(({ kind }) => kind === "reap");
    },
    [Symbol.dispose](): void {
      store.close();
      database[Symbol.dispose]();
    },
  };
}

function receipt(db: Database, id: string): unknown {
  return db.query("SELECT state, bytes, inodes FROM workspace_gc WHERE leaseId = ?").get(id);
}

// Kills: collecting before the retention deadline or cleanup proof, or reaping an absent or active tree.
test("retention is inclusive at the deadline and an absent tree never reaps", async () => {
  using f = fixture();
  for (const id of ["retained", "missing", "active", "pending"]) f.acquire(id);
  for (const id of ["retained", "active", "pending"]) f.trees.set(id, usage);
  f.release("retained");
  f.release("missing");
  expect(f.store.release("pending", client).changed).toBe(true);
  f.advance(9);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.measurements).toEqual([]);
  f.advance(1);
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.removals).toEqual(["retained"]);
  expect(f.reap()).toMatchObject([{ leaseId: "retained", client, atS: 110 }]);
  using db = new Database(f.path);
  expect(receipt(db, "missing")).toEqual({ state: "absent", bytes: null, inodes: null });
});

// Kills: losing the durable measurement before deletion, remeasuring after restart, or splitting reap from its event.
test("retries removing with recorded counts across failure before and after the unlink", async () => {
  using f = fixture();
  f.acquire("retained");
  f.release("retained");
  f.advance(10);
  f.trees.set("retained", usage);
  using db = new Database(f.path);
  const failed = {
    ...f.backend,
    removeWorkspaceTree(id: string): Promise<void> {
      expect(receipt(db, id)).toEqual({ state: "removing", ...usage });
      return Promise.reject(new Error("removal interrupted"));
    },
  };
  expect(await collectWorkspaces({ ...f.options, resolveBackend: () => failed })).toEqual(zero);
  expect(f.reap()).toEqual([]);
  f.restart();
  db.run(`CREATE TRIGGER cut_power BEFORE INSERT ON events WHEN NEW.kind = 'reap'
    BEGIN SELECT RAISE(FAIL, 'event write interrupted'); END`);
  const failure = await collectWorkspaces(f.options).catch((error: unknown) => error);
  expect(failure instanceof Error ? failure.message : failure).toContain("event write interrupted");
  expect(f.trees.has("retained")).toBe(false);
  expect(receipt(db, "retained")).toEqual({ state: "removing", ...usage });
  expect(f.reap()).toEqual([]);
  db.run("DROP TRIGGER cut_power");
  f.restart();
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.measurements).toEqual(["retained"]);
  expect(f.removals).toEqual(["retained", "retained"]);
  expect(receipt(db, "retained")).toEqual({ state: "reaped", ...usage });
  expect(f.reap()).toMatchObject([{ leaseId: "retained" }]);
});

// Kills: counting two terminal writes when a concurrent retry removes the same tree.
test("concurrent collectors credit a receipt only once across SQLite connections", async () => {
  using f = fixture();
  f.acquire("retained");
  f.release("retained");
  f.advance(10);
  f.trees.set("retained", usage);
  const started = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  const first = collectWorkspaces({
    ...f.options,
    resolveBackend: () => ({
      ...f.backend,
      async removeWorkspaceTree(id: string): Promise<void> {
        started.resolve(undefined);
        await resume.promise;
        await f.backend.removeWorkspaceTree(id);
      },
    }),
  });
  await started.promise;
  const second = new LeaseStore(f.path, () => f.now);
  try {
    expect(await collectWorkspaces({ ...f.options, store: second })).toEqual(one);
    resume.resolve(undefined);
    expect(await first).toEqual(zero);
    expect(f.reap()).toMatchObject([{ leaseId: "retained" }]);
  } finally {
    resume.resolve(undefined);
    second.close();
  }
});

// Kills: using client retention under pressure, dropping the floor, choosing the newest, or measuring only once.
test("node pressure is global, oldest first, floored, and stops once both thresholds clear", async () => {
  using f = fixture();
  for (const id of ["old", "next", "floor", "young"]) {
    f.acquire(id, "other");
    f.trees.set(id, usage);
  }
  f.release("old", "other");
  f.advance(1);
  f.release("next", "other");
  f.advance(1);
  f.release("floor", "other");
  f.advance(3);
  f.release("young", "other");
  const { store, resolveBackend, signal } = f.options;
  const samples: number[] = [];
  const result = await collectUnderPressure({
    store,
    resolveBackend,
    signal,
    policy,
    thresholds: { minDiskGiB: 10, minInodesPct: 20 },
    measure() {
      const removed = f.removals.length;
      samples.push(removed);
      return Promise.resolve({
        freeDiskGiB: removed === 0 ? 9 : 10,
        freeInodesPct: removed < 2 ? 19 : 20,
      });
    },
  });
  expect(result).toEqual({ removed: 2, bytes: 4096, inodes: 6 });
  expect(f.removals).toEqual(["old", "next"]);
  expect(samples).toEqual([0, 1, 2]);
  expect(
    await collectUnderPressure({
      store,
      resolveBackend,
      signal,
      policy,
      thresholds: { minDiskGiB: 10 },
      measure: () => Promise.resolve({ freeDiskGiB: 1, freeInodesPct: 100 }),
    }),
  ).toEqual(one);
  expect(f.removals).toEqual(["old", "next", "floor"]);
});

// Kills: bypassing maintenance or caller scope, allowing selectors, or refreshing the idle clock after GC.
test("the gc verb returns contract counts for the authenticated lease's client only", async () => {
  using f = fixture();
  for (const [id, owner] of [
    ["ours", client],
    ["theirs", "other"],
  ] as const) {
    f.acquire(id, owner);
    f.release(id, owner);
    f.trees.set(id, usage);
  }
  f.advance(10);
  const handlers = { structured: createGcHandler(f.options) };
  const request = { command: "gc", chunks: [encode(line("gc"))], handlers, ready: false };
  expect(await exchange(request)).toMatchObject({ sshExit: 65, stdout: "" });
  expect(
    await exchange({
      ...request,
      maintenance: true,
      chunks: [encode(line("gc", { client: "other" }))],
    }),
  ).toMatchObject({ sshExit: 65, stdout: "" });
  expect(f.measurements).toEqual([]);
  const idleRefreshes: boolean[] = [];
  const reply = await exchange({
    ...request,
    maintenance: true,
    begin(operation) {
      expect(operation).toMatchObject({ idleNeutral: true });
      return {
        ok: true,
        signal: new AbortController().signal,
        finish(refreshIdle): undefined {
          idleRefreshes.push(refreshIdle);
          return undefined;
        },
      };
    },
  });
  expect(reply.sshExit).toBe(0);
  expect(idleRefreshes).toEqual([false]);
  expect(JSON.parse(reply.stdout)).toEqual(one);
  expect(f.removals).toEqual(["ours"]);
  expect(f.reap("other")).toEqual([]);
});

// Kills: accepting a malformed retention policy or using half of the backend GC port.
test("invalid retention and incomplete backend ports never touch workspace trees", async () => {
  using f = fixture();
  f.acquire("retained");
  f.release("retained");
  f.advance(10);
  for (const invalid of [
    { retainS: 1, minRetainS: 2 },
    { retainS: 0.5, minRetainS: 0 },
    { retainS: 1, minRetainS: -1 },
  ]) {
    expect(
      await collectWorkspaces({ ...f.options, policy: invalid }).catch((error: unknown) => error),
    ).toEqual(new TypeError("Invalid workspace retention policy"));
  }
  expect(
    await collectWorkspaces({
      ...f.options,
      resolveBackend: () => ({
        measureWorkspaceTree: f.backend.measureWorkspaceTree.bind(f.backend),
      }),
    }),
  ).toEqual(zero);
  expect(f.measurements).toEqual([]);
});

// Kills: defaulting legacy rows to owned, backfilling from cleaned rather than end events, or trusting an old unit's mount.
test("v4 migration backfills only end events and excludes legacy workspaces and possibly borrowed mounts", async () => {
  using f = fixture();
  f.acquire("legacy-ended");
  f.acquire("legacy-live");
  f.trees.set("legacy-ended", usage);
  expect(f.store.release("legacy-ended", client).changed).toBe(true);
  f.advance(1);
  expect(f.store.markCleaned("legacy-ended").changed).toBe(true);
  using db = new Database(f.path);
  stripFixtureV5(db);
  db.run("PRAGMA user_version = 4");
  f.restart();
  f.acquire("new");
  f.trees.set("new", usage);
  f.release("new");
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
  expect(db.query("SELECT id, endedAtS, workspaceOwned FROM leases ORDER BY id").all()).toEqual([
    { id: "legacy-ended", endedAtS: 100, workspaceOwned: 0 },
    { id: "legacy-live", endedAtS: null, workspaceOwned: 0 },
    { id: "new", endedAtS: 101, workspaceOwned: 1 },
  ]);
  f.advance(10);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.store.release("legacy-live", client).changed).toBe(true);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.measurements).toEqual([]);
  expect(f.store.markCleaned("legacy-live").changed).toBe(true);
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.removals).toEqual(["new"]);
  expect(db.query("SELECT leaseId FROM workspace_gc").all()).toEqual([{ leaseId: "new" }]);
  expect(f.trees.get("legacy-ended")).toEqual(usage);
});

// Kills: collecting a preempted lease at the retention boundary before its recorded deadline.
test("cleaned preempted leases remain protected until their recorded expiration", async () => {
  using f = fixture();
  f.acquire("preempted");
  expect(f.store.preempt("preempted").changed).toBe(true);
  expect(f.store.markCleaned("preempted").changed).toBe(true);
  f.trees.set("preempted", usage);
  f.advance(19);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.measurements).toEqual([]);
  f.advance(1);
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.store.list(client).leases).toMatchObject([{ id: "preempted", state: "preempted" }]);
});

// Kills: treating an interrupted measurement as a terminal claim or removing after the caller's signal aborts.
test("restart remeasures a claim interrupted before the durable removal receipt", async () => {
  using f = fixture();
  using db = new Database(f.path);
  f.acquire("retained");
  f.trees.set("retained", usage);
  f.release("retained");
  f.advance(10);
  const controller = new AbortController();
  expect(
    await collectWorkspaces({
      ...f.options,
      signal: controller.signal,
      resolveBackend: () => ({
        ...f.backend,
        measureWorkspaceTree(id: string): Promise<WorkspaceTreeUsage | undefined> {
          controller.abort();
          return f.backend.measureWorkspaceTree(id);
        },
      }),
    }),
  ).toEqual(zero);
  expect(receipt(db, "retained")).toEqual({ state: "claimed", bytes: null, inodes: null });
  f.restart();
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.measurements).toEqual(["retained", "retained"]);
  expect(f.removals).toEqual(["retained"]);
});

type ModelLease = {
  readonly owner: string;
  readonly expires: number;
  readonly owned: boolean;
  readonly present: boolean;
  state: "active" | "released" | "expired" | "preempted";
  pending: boolean;
  ended: number;
};

const owners = [client, "client-b"] as const;
function randomSource(initialSeed: number): (size: number) => number {
  let seed = initialSeed;
  return (size) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) % size;
  };
}

class LifecycleModel {
  readonly leases = new Map<string, ModelLease>();
  private readonly f: GcFixture;
  private readonly random: (size: number) => number;

  constructor(f: GcFixture, random: (size: number) => number) {
    this.f = f;
    this.random = random;
  }

  add(id: string, owner: string, owned: boolean): void {
    const ttl = 10 + this.random(11);
    const present = !owned || this.random(4) !== 0;
    this.f.acquire(id, owner, ttl);
    if (present) this.f.trees.set(id, usage);
    this.leases.set(id, {
      owner,
      expires: this.f.now + ttl,
      owned,
      present,
      state: "active",
      pending: false,
      ended: 0,
    });
  }

  private recordEnd(row: ModelLease, state: Exclude<ModelLease["state"], "active">): void {
    row.ended = this.f.now;
    row.pending = true;
    row.state = state;
  }

  private choose(filter: (row: ModelLease) => boolean): [string, ModelLease] | undefined {
    const rows = [...this.leases].filter(([, row]) => filter(row));
    return rows[this.random(rows.length)];
  }

  end(state: "released" | "preempted"): void {
    const target = this.choose((row) => row.state === "active");
    if (target === undefined) return;
    const [id, row] = target;
    const outcome =
      state === "released" ? this.f.store.release(id, row.owner) : this.f.store.preempt(id);
    expect(outcome.changed).toBe(true);
    this.recordEnd(row, state);
  }

  clean(): void {
    const target = this.choose((row) => row.pending);
    if (target === undefined) return;
    const [id, row] = target;
    expect(this.f.store.markCleaned(id).changed).toBe(true);
    row.pending = false;
  }

  tick(seconds: number): void {
    this.f.advance(seconds);
    const expired: string[] = [];
    for (const [id, row] of this.leases) {
      if (row.state === "active" && row.expires <= this.f.now) {
        this.recordEnd(row, "expired");
        expired.push(id);
      }
    }
    expect(
      this.f.store
        .expireDue()
        .leases.map(({ id }) => id)
        .sort(),
    ).toEqual(expired.sort());
  }

  assertSafe(id: string, owner: string): void {
    const row = this.leases.get(id);
    expect(row).toMatchObject({ owner, owned: true, pending: false });
    if (row === undefined) throw new Error("Unknown GC lease");
    expect(row.state).not.toBe("active");
    expect(this.f.now - row.ended).toBeGreaterThanOrEqual(policy.retainS);
    if (row.state === "preempted") expect(this.f.now).toBeGreaterThanOrEqual(row.expires);
  }

  async collect(owner: string, fault: number, db: Database): Promise<void> {
    const f = this.f;
    const controller = new AbortController();
    const before = f.reap(owner).length;
    const visits: string[] = [];
    const backend: Backend = {
      measureWorkspaceTree(id: string): Promise<WorkspaceTreeUsage | undefined> {
        visits.push(id);
        if (fault === 2) controller.abort();
        return f.backend.measureWorkspaceTree(id);
      },
      removeWorkspaceTree(id: string): Promise<void> {
        visits.push(id);
        if (fault === 1) return Promise.reject(new Error("before unlink"));
        return f.backend.removeWorkspaceTree(id);
      },
    };
    if (fault === 3)
      db.run(`CREATE TRIGGER interrupt_gc BEFORE INSERT ON events
      WHEN NEW.kind = 'reap' BEGIN SELECT RAISE(FAIL, 'after unlink'); END`);
    const result = await exchange({
      command: "gc",
      chunks: [encode(line("gc", {}, token({ client: owner })))],
      record: { ...lease, client: owner },
      clientId: owner,
      maintenance: true,
      handlers: { structured: createGcHandler({ ...f.options, resolveBackend: () => backend }) },
      begin: () => ({ ok: true, signal: controller.signal, finish: (): undefined => undefined }),
    });
    if (fault === 3) db.run("DROP TRIGGER interrupt_gc");
    for (const id of visits) this.assertSafe(id, owner);
    const removed = f.reap(owner).length - before;
    if (result.sshExit === 0)
      expect(result.stdout).toBe(
        JSON.stringify({ removed, bytes: removed * usage.bytes, inodes: removed * usage.inodes }) +
          "\n",
      );
    else {
      expect([2, 3]).toContain(fault);
      if (fault === 3) expect(removed).toBe(0);
    }
    if (fault !== 0) f.restart();
  }
}

// Kills: removing outside the caller, retention, cleanup or ownership fences, or emitting missing/duplicate reap on restart.
test("seeded lease and GC interleavings satisfy the lifecycle and receipt invariants", async () => {
  using f = fixture();
  using db = new Database(f.path);
  const random = randomSource(0x87ac15);
  const model = new LifecycleModel(f, random);
  model.add("legacy", client, false);
  model.end("released");
  model.clean();
  db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = 'legacy'");

  for (let step = 0; step < 400; step++) {
    const owner = random(2) === 0 ? owners[0] : owners[1];
    switch (random(9)) {
      case 0:
        model.add(`lease-${String(step)}`, owner, true);
        break;
      case 1:
        model.end("released");
        break;
      case 2:
        model.end("preempted");
        break;
      case 3:
        model.clean();
        break;
      case 4:
        model.tick(random(10));
        break;
      default:
        await model.collect(owner, random(4), db);
        break;
    }
  }
  model.tick(100);
  while ([...model.leases.values()].some((row) => row.pending)) model.clean();
  model.tick(100);
  for (const owner of owners) await model.collect(owner, 0, db);
  const removed = [...new Set(f.removals)].sort();
  const reaps = owners
    .flatMap((owner) => f.reap(owner))
    .map(({ leaseId }) => leaseId)
    .sort();
  const expected = [...model.leases]
    .filter(([, row]) => row.owned && row.present)
    .map(([id]) => id)
    .sort();
  expect(expected.length).toBeGreaterThan(10);
  expect(removed).toEqual(expected);
  expect(reaps).toEqual(expected);
  expect([...f.trees.keys()]).toEqual(["legacy"]);
});

// Kills: allowing an already-open legacy writer to insert a new unowned lease after GC checks for legacy units.
test("migration fences legacy acquire writers as well as legacy rows", () => {
  using f = fixture();
  using db = new Database(f.path);
  expect(() =>
    db.run(`
    INSERT INTO leases (id, client, kind, class, pool, slot, memGiB, cpuPct,
      createdAtS, expiresAtS, maxTtlS, lastActivityS, state)
    VALUES ('late', 'legacy', 'check', 'small', 'p', 's', 1, 100, 100, 110, 10, 100, 'active')
  `),
  ).toThrow("lease workspace ownership is required");
  expect(f.store.list("legacy").leases).toEqual([]);
});
