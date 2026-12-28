import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type {
  DependencyCollectionClaim,
  DependencyCollectionOptions,
  DependencyCollectionResult,
  NodeService,
  UnrecordedDependencyEntry,
} from "../src/index.js";

import { createNodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { built, FakeDependencyPreparer, prepareArgs } from "./dependency-fakes.js";
import { clock, temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, ready } from "./node-service-fixture.js";

const owner = "synthetic-cache";
const namespace = "a".repeat(64);
const nothing: DependencyCollectionResult = { status: "complete", removed: 0, deferred: 0 };
const one: DependencyCollectionResult = { status: "complete", removed: 1, deferred: 0 };

function onDisk(
  key: string,
  publishedAtS: number,
  address = { namespace },
): UnrecordedDependencyEntry {
  return {
    ...address,
    cacheKey: key.repeat(64),
    manifestSha256: "f".repeat(64),
    bytes: 100,
    inodes: 10,
    publishedAtS,
    generation: `found-${key}`,
  };
}

interface Cache {
  readonly f: ReturnType<typeof configure>;
  readonly service: NodeService;
  /** What the cache holds. A test puts entries here that nothing recorded. */
  readonly disk: UnrecordedDependencyEntry[];
  readonly claims: DependencyCollectionClaim[];
  readonly now: number;
  /** Runs once the owner has listed the entries, before the node records them. */
  listed: () => void;
}

/** A node over a cache whose owner reports, and removes from, `disk`. */
async function cache(path: string): Promise<Cache> {
  const f = configure(path);
  const disk: UnrecordedDependencyEntry[] = [];
  const claims: DependencyCollectionClaim[] = [];
  const hook = { listed: (): void => undefined };
  const service = await createNodeService({
    ...f.deps,
    dependencyRetention: {
      id: owner,
      unrecorded: (accounted) => {
        const found = disk.filter((entry) => !accounted(entry));
        hook.listed();
        return Promise.resolve(found);
      },
      remove: (claim) => {
        claims.push(claim);
        const at = disk.findIndex(({ generation }) => generation === claim.generation);
        if (at !== -1) disk.splice(at, 1);
        return Promise.resolve("removed");
      },
    },
  });
  return Object.assign(hook, { f, service, disk, claims, now: f.base.state.now });
}

function collect(
  { service }: Cache,
  minimumAgeS = 0,
  options?: DependencyCollectionOptions,
): Promise<DependencyCollectionResult> {
  if (service.collectDependencies === undefined) throw new Error("Expected opt-in collection");
  return service.collectDependencies(minimumAgeS, options);
}

function records(path: string): unknown[] {
  using db = new Database(path);
  return db
    .query("SELECT client, cacheKey, bytes, lastUsedAtS FROM dependency_entries ORDER BY cacheKey")
    .all();
}

// Kills: never collecting an entry that has no record, or collecting it before its minimum age.
test("an entry without a record is recorded, waits its minimum age and is collected", async () => {
  using db = temporaryDatabase();
  const state = await cache(db.path);
  try {
    const { cacheKey, generation, manifestSha256 } = onDisk("b", 0);
    state.disk.push(onDisk("b", state.now - 5));
    expect(await collect(state, 10)).toEqual(nothing);
    expect(state.claims).toEqual([]);
    expect(records(db.path)).toEqual([
      { client: "", cacheKey, bytes: 100, lastUsedAtS: state.now - 5 },
    ]);
    state.f.base.state.now += 5;
    expect(await collect(state, 10)).toEqual(one);
    expect(state.claims).toMatchObject([
      { namespace, cacheKey, owner, generation, manifestSha256 },
    ]);
    expect(records(db.path)).toEqual([]);
    expect(state.disk).toEqual([]);
  } finally {
    await state.service.close();
  }
});

// Kills: recording an entry whose fill has yet to record it, or whose lease may still mount it.
test("an entry is left to the running prepare that pinned its address", async () => {
  using db = temporaryDatabase();
  const state = await cache(db.path);
  const { f, service } = state;
  const filling = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  const fake = new FakeDependencyPreparer();
  f.controls.dependencies = fake;
  f.controls.classPrepareNetwork = "registry";
  f.controls.dataPlanePrepareNetwork = "registry";
  fake.onFill = async (): ReturnType<FakeDependencyPreparer["onFill"]> => {
    filling.resolve(undefined);
    await resume.promise;
    return { ...built, publication: { owner, generation: "filled" } };
  };
  try {
    const active = await lease(service, f);
    await ready(service, active);
    const preparing = exchange(service, active, "prepare", prepareArgs);
    try {
      expect(await Promise.race([filling.promise, preparing])).toBeUndefined();
      const [prepared] = fake.tuples;
      if (prepared === undefined) throw new Error("Expected the prepared tuple");
      state.disk.push({
        ...onDisk("b", 0),
        cacheKey: prepared.cacheKey,
        namespace: prepared.namespace,
      });
      expect(await collect(state)).toEqual(nothing);
      expect(records(db.path)).toEqual([]);
    } finally {
      resume.resolve(undefined);
      expect((await preparing).sshExit).toBe(0);
    }
    expect(await collect(state)).toEqual(nothing);
    expect(records(db.path)).toMatchObject([{ client: fake.tuples[0]?.client }]);
    expect(state.claims).toEqual([]);
  } finally {
    await service.close();
  }
});

// Kills: keeping an entry for ever because of the pin a crash left behind, or taking the pin of a
// lease whose unit is not proven gone for one.
test.each([
  ["has ended", "released", 0, one],
  ["ended with its cleanup pending", "released", 1, nothing],
  ["is active", "active", 0, nothing],
] as const)("an entry pinned by a lease that %s", async (_name, leaseState, pending, outcome) => {
  using db = temporaryDatabase();
  const state = await cache(db.path);
  try {
    const active = await lease(state.service, state.f);
    const entry = onDisk("b", state.now - 5);
    state.disk.push(entry);
    using sql = new Database(db.path);
    sql.run(
      "INSERT INTO dependency_pins (id, leaseId, namespace, cacheKey, client) VALUES ('left', ?, ?, ?, 'x')",
      [active.leaseId, entry.namespace, entry.cacheKey],
    );
    sql.run("UPDATE leases SET state = ?, cleanupPending = ? WHERE id = ?", [
      leaseState,
      pending,
      active.leaseId,
    ]);
    expect(await collect(state)).toEqual(outcome);
    expect(state.claims).toHaveLength(outcome.removed);
    sql.run("UPDATE leases SET state = 'released', cleanupPending = 0 WHERE id = ?", [
      active.leaseId,
    ]);
  } finally {
    await state.service.close();
  }
});

// Kills: recording a listed entry without looking again whether a fill has recorded its address, or
// a prepare has pinned it, since the listing.
test.each(["recorded", "pinned"] as const)(
  "an entry whose address is %s after the listing is not recorded as found",
  async (change) => {
    using db = temporaryDatabase();
    const state = await cache(db.path);
    const seed = new LeaseStore(db.path, clock);
    try {
      const active = await lease(state.service, state.f);
      const entry = onDisk("b", state.now - 5);
      const tuple = { client: "client", namespace, cacheKey: entry.cacheKey };
      state.disk.push(entry);
      state.listed = (): void => {
        if (change === "recorded") {
          seed.dependencyCache.recordEntry(tuple, built, state.now, { owner, generation: "new" });
          return;
        }
        const pin = seed.dependencyCache.pin(tuple, active.leaseId);
        if (pin === undefined || pin === false) throw new Error("Expected a pin");
      };
      expect(await collect(state, 1)).toEqual(nothing);
      expect(records(db.path)).toMatchObject(change === "recorded" ? [{ client: "client" }] : []);
      expect(records(db.path)).toHaveLength(change === "recorded" ? 1 : 0);
      expect(state.claims).toEqual([]);
    } finally {
      seed.close();
      await state.service.close();
    }
  },
);

// Kills: leaving entries without a record out of the usage the watermarks compare.
test("entries without a record count towards the watermarks", async () => {
  using db = temporaryDatabase();
  const state = await cache(db.path);
  try {
    state.disk.push(onDisk("b", state.now - 5), onDisk("c", state.now - 6), onDisk("d", 0));
    const watermarks = { high: { bytes: 299, inodes: 99 }, low: { bytes: 100, inodes: 99 } };
    expect(await collect(state, 0, { watermarks })).toMatchObject({ removed: 2 });
    expect(state.claims.map(({ generation }) => generation)).toEqual(["found-d", "found-c"]);
    expect(await collect(state, 0, { watermarks })).toMatchObject({ status: "below-watermark" });
  } finally {
    await state.service.close();
  }
});

// Kills: a dry run that records what it found, omits it, or lists it out of order or too early.
test("a dry run lists entries without a record and records nothing", async () => {
  using db = temporaryDatabase();
  const state = await cache(db.path);
  const recorded = { client: "example", namespace, cacheKey: "e".repeat(64) };
  const seed = new LeaseStore(db.path, clock);
  try {
    seed.dependencyCache.recordEntry(recorded, built, state.now - 20, {
      owner,
      generation: "recorded",
    });
    state.disk.push(
      onDisk("b", state.now - 5),
      onDisk("c", state.now - 15),
      onDisk("d", state.now - 30),
    );
    const listed = async (options: DependencyCollectionOptions): Promise<unknown> =>
      (await collect(state, 10, { ...options, dryRun: true })).candidates?.map(
        ({ client, cacheKey }) => `${client}:${cacheKey.slice(0, 1)}`,
      );
    expect(await listed({})).toEqual([":d", "example:e", ":c"]);
    const total = { bytes: built.bytes + 300, inodes: built.inodes + 30 };
    expect(await listed({ watermarks: { high: total, low: total } })).toBeUndefined();
    const high = { ...total, bytes: total.bytes - 1 };
    expect(await listed({ watermarks: { high, low: high } })).toEqual([":d"]);
    expect(records(db.path)).toHaveLength(1);
    expect(state.claims).toEqual([]);
  } finally {
    seed.close();
    await state.service.close();
  }
});

// Kills: leaving the record of a found entry beside the one of the fill that replaced it.
test("a new publish at a found entry's address replaces its record", async () => {
  using db = temporaryDatabase();
  const state = await cache(db.path);
  const seed = new LeaseStore(db.path, clock);
  try {
    const found = onDisk("b", state.now - 5);
    state.disk.push(found);
    expect(await collect(state, 10)).toEqual(nothing);
    const tuple = { client: "example", namespace, cacheKey: found.cacheKey };
    seed.dependencyCache.recordEntry(tuple, built, state.now, { owner, generation: "filled" });
    expect(records(db.path)).toMatchObject([{ client: "example", bytes: built.bytes }]);
    expect(await collect(state, 0)).toEqual(one);
    expect(state.claims).toMatchObject([{ client: "example", generation: "filled" }]);
  } finally {
    seed.close();
    await state.service.close();
  }
});

// Kills: using a found entry for a client, although nothing says which client filled it.
test("a found entry is not offered to any client", async () => {
  using db = temporaryDatabase();
  const state = await cache(db.path);
  const seed = new LeaseStore(db.path, clock);
  try {
    const { cacheKey } = onDisk("b", 0);
    state.disk.push(onDisk("b", state.now));
    expect(await collect(state, 10)).toEqual(nothing);
    expect(records(db.path)).toHaveLength(1);
    expect(seed.dependencyCache.entry({ client: "example", namespace, cacheKey })).toBeUndefined();
  } finally {
    seed.close();
    await state.service.close();
  }
});
