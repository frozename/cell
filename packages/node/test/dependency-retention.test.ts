import type { CacheTuple, DependencyViews, EntryCheck, FillOutcome } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
  DependencyCollectionClaim,
  DependencyCollectionResult,
  NodeService,
} from "../src/index.js";

import { createNodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { built, FakeDependencyPreparer, prepareArgs } from "./dependency-fakes.js";
import { clock, temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, ready, refused } from "./node-service-fixture.js";

const owner = "synthetic-cache";
const publication = { owner, generation: "first-publication" };
const tuple = { client: "example", namespace: "a".repeat(64), cacheKey: "b".repeat(64) };

function collect(service: NodeService, minimumAgeS: number): Promise<DependencyCollectionResult> {
  if (service.collectDependencies === undefined) throw new Error("Expected opt-in collection");
  return service.collectDependencies(minimumAgeS);
}

function preparer(
  f: ReturnType<typeof configure>,
  fake = new FakeDependencyPreparer(),
): FakeDependencyPreparer {
  f.controls.dependencies = fake;
  f.controls.classPrepareNetwork = "registry";
  f.controls.dataPlanePrepareNetwork = "registry";
  fake.onFill = (): Promise<FillOutcome> => Promise.resolve({ ...built, publication });
  return fake;
}

async function stopped(
  service: NodeService,
  f: ReturnType<typeof configure>,
  leaseId: string,
): Promise<void> {
  expect(await service.control.release(f.base.auth({ leaseId }))).toMatchObject({ ok: true });
}

// Kills: pinning only after mount, dropping the mounted pin on promotion, or leaking pins after proven cleanup.
test("opt-in prepare protects the tuple during exposure and until the unit has stopped", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const exposed = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  class HeldExposure extends FakeDependencyPreparer {
    override async expose(views: DependencyViews | null): Promise<void> {
      exposed.resolve(undefined);
      await resume.promise;
      await super.expose(views);
    }
  }
  const fake = preparer(f, new HeldExposure());
  const removals: DependencyCollectionClaim[] = [];
  const service = await createNodeService({
    ...f.deps,
    dependencyRetention: {
      id: owner,
      remove: (claim) => {
        removals.push(claim);
        return Promise.resolve("removed");
      },
    },
  });
  try {
    const active = await lease(service, f);
    await ready(service, active);
    const preparing = exchange(service, active, "prepare", prepareArgs);
    try {
      expect(await Promise.race([exposed.promise, preparing])).toBeUndefined();
      expect(await collect(service, 0)).toEqual({ status: "complete", removed: 0, deferred: 0 });
      expect(removals).toEqual([]);
    } finally {
      resume.resolve(undefined);
      expect((await preparing).sshExit).toBe(0);
    }
    expect(await collect(service, 0)).toEqual({ status: "complete", removed: 0, deferred: 0 });
    await stopped(service, f, active.leaseId);
    expect(await collect(service, 0)).toEqual({ status: "complete", removed: 1, deferred: 0 });
    expect(removals).toHaveLength(1);
    expect(removals[0]).toMatchObject({ ...fake.tuples[0], ...publication });
  } finally {
    await service.close();
  }
});

// Kills: acquiring the durable pin after the first cache check.
test("warm prepare pins before checking the on-disk entry", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const checking = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  class HeldCheck extends FakeDependencyPreparer {
    override async checkEntry(tuple: CacheTuple, digest: string): Promise<EntryCheck> {
      checking.resolve(undefined);
      await resume.promise;
      return await super.checkEntry(tuple, digest);
    }
  }
  const service = await createNodeService({
    ...f.deps,
    dependencyRetention: { id: owner, remove: () => Promise.resolve("removed") },
  });
  try {
    preparer(f);
    const first = await lease(service, f);
    await ready(service, first);
    expect((await exchange(service, first, "prepare", prepareArgs)).sshExit).toBe(0);
    await stopped(service, f, first.leaseId);
    const fake = preparer(f, new HeldCheck());
    const second = await lease(service, f);
    await ready(service, second);
    const preparing = exchange(service, second, "prepare", prepareArgs);
    try {
      expect(await Promise.race([checking.promise, preparing])).toBeUndefined();
      expect(await collect(service, 0)).toEqual({ status: "complete", removed: 0, deferred: 0 });
    } finally {
      resume.resolve(undefined);
      expect((await preparing).sshExit).toBe(0);
    }
    expect(fake.calls).toEqual(["readInputs", "checkEntry", "expose"]);
  } finally {
    await service.close();
  }
});

// Kills: checking claims after touching the backend or locking collectors by a database alias.
test("a durable collection claim fences prepare and a competing collector", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const claimed = Promise.withResolvers<DependencyCollectionClaim>();
  const resume = Promise.withResolvers<"removed">();
  const dependencyRetention = {
    id: owner,
    remove: (claim: DependencyCollectionClaim): Promise<"removed"> => {
      claimed.resolve(claim);
      return resume.promise;
    },
  };
  const first = await createNodeService({ ...f.deps, dependencyRetention });
  const alias = join(dirname(db.path), "alias.sqlite");
  await symlink(db.path, alias);
  const competitor = await createNodeService({
    ...f.deps,
    databasePath: alias,
    dependencyRetention,
  });
  try {
    preparer(f);
    const old = await lease(first, f);
    await ready(first, old);
    expect((await exchange(first, old, "prepare", prepareArgs)).sshExit).toBe(0);
    await stopped(first, f, old.leaseId);

    const consumer = preparer(f);
    const active = await lease(first, f);
    await ready(first, active);
    const collecting = collect(first, 0);
    try {
      expect(await Promise.race([claimed.promise, collecting])).toMatchObject(publication);
      refused(await exchange(first, active, "prepare", prepareArgs), "unavailable");
      expect(consumer.calls).toEqual(["readInputs"]);
      expect(await collect(competitor, 0)).toEqual({ status: "busy", removed: 0, deferred: 0 });
    } finally {
      resume.resolve("removed");
      expect(await collecting).toEqual({ status: "complete", removed: 1, deferred: 0 });
    }
    expect((await exchange(first, active, "prepare", prepareArgs)).sshExit).toBe(0);
    expect(consumer.calls).toEqual(["readInputs", "readInputs", "suspend", "fill", "expose"]);
  } finally {
    await Promise.all([first.close(), competitor.close()]);
  }
});

function entry(path: string, address: CacheTuple): unknown {
  using db = new Database(path);
  return db
    .query("SELECT * FROM dependency_entries WHERE client = ? AND namespace = ? AND cacheKey = ?")
    .get(address.client, address.namespace, address.cacheKey);
}

// Kills: using creation time instead of last use, adopting legacy entries, or skipping a cutoff equality.
test("collection requires a caller cutoff and preserves unknown or recently used entries", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const removals: DependencyCollectionClaim[] = [];
  const service = await createNodeService({
    ...f.deps,
    dependencyRetention: {
      id: owner,
      remove: (claim) => {
        removals.push(claim);
        return Promise.resolve("removed");
      },
    },
  });
  const seed = new LeaseStore(db.path, clock);
  const legacy = { ...tuple, cacheKey: "c".repeat(64) };
  const foreign = { ...tuple, cacheKey: "d".repeat(64) };
  const aliased = { ...tuple, cacheKey: "e".repeat(64) };
  const alias = { ...aliased, client: "different-client" };
  const now = f.base.state.now;
  try {
    seed.dependencyCache.recordEntry(tuple, built, now - 20, publication);
    seed.dependencyCache.touch(tuple, now - 4);
    seed.dependencyCache.recordEntry(legacy, built, now - 30);
    seed.dependencyCache.recordEntry(foreign, built, now - 30, { ...publication, owner: "other" });
    seed.dependencyCache.recordEntry(aliased, built, now - 30, publication);
    seed.dependencyCache.recordEntry(alias, built, now - 30);
    expect(await collect(service, 5)).toEqual({ status: "complete", removed: 0, deferred: 0 });
    const invalidAge = await collect(service, Number.NaN).catch((error: unknown) => error);
    expect(invalidAge).toMatchObject({
      message: "Dependency collection minimum age must be a nonnegative integer",
    });
    expect(removals).toEqual([]);
    expect(await collect(service, 4)).toEqual({ status: "complete", removed: 1, deferred: 0 });
    expect(entry(db.path, tuple)).toBeNull();
    expect(entry(db.path, legacy)).toMatchObject(legacy);
    expect(entry(db.path, foreign)).toMatchObject(foreign);
    expect(entry(db.path, aliased)).toMatchObject(aliased);
    expect(entry(db.path, alias)).toMatchObject(alias);
  } finally {
    seed.close();
    await service.close();
  }
});

// Kills: clearing the claim or accounting after failure, or issuing a new claim after reopening.
test("an interrupted cleanup keeps accounting and retries the same claim after reopen", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const attempts: DependencyCollectionClaim[] = [];
  const tree = join(dirname(db.path), "prepared-tree");
  await Bun.write(tree, publication.generation);
  const dependencyRetention = {
    id: owner,
    remove: async (claim: DependencyCollectionClaim): Promise<"removed"> => {
      attempts.push(claim);
      if (attempts.length === 1) {
        expect(await Bun.file(tree).text()).toBe(claim.generation);
        await rm(tree);
        throw new Error("synthetic interruption after removal");
      }
      expect(await Bun.file(tree).exists()).toBe(false);
      return "removed";
    },
  };
  const first = await createNodeService({ ...f.deps, dependencyRetention });
  const seed = new LeaseStore(db.path, clock);
  try {
    seed.dependencyCache.recordEntry(tuple, built, 100, publication);
    expect(await collect(first, 0)).toEqual({ status: "complete", removed: 0, deferred: 1 });
    expect(await Bun.file(tree).exists()).toBe(false);
    expect(entry(db.path, tuple)).toMatchObject({ bytes: built.bytes, inodes: built.inodes });
  } finally {
    seed.close();
    await first.close();
  }

  const restarted = await createNodeService({ ...f.deps, dependencyRetention });
  try {
    expect(await collect(restarted, 0)).toEqual({ status: "complete", removed: 1, deferred: 0 });
    expect(entry(db.path, tuple)).toBeNull();
    expect(await collect(restarted, 0)).toEqual({ status: "complete", removed: 0, deferred: 0 });
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual(attempts[1]);
    expect(typeof attempts[0]?.claimId).toBe("string");
  } finally {
    await restarted.close();
  }
});

// Kills: enabling manual collection or enrolling published entries without an explicit opt-in.
test("normal prepare leaves the retention catalogue absent", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  preparer(f);
  const service = await createNodeService(f.deps);
  try {
    const active = await lease(service, f);
    await ready(service, active);
    expect((await exchange(service, active, "prepare", prepareArgs)).sshExit).toBe(0);
    expect(service.collectDependencies).toBeUndefined();
    using sql = new Database(db.path);
    expect(
      sql.query("SELECT name FROM sqlite_schema WHERE name = 'dependency_pins'").get(),
    ).toBeNull();
  } finally {
    await service.close();
  }
});

// Kills: dropping a durable pin after an unproven exposure or cleanup, or expiring it by age at restart.
test.each(["exposure", "cleanup"] as const)(
  "%s uncertainty preserves the tuple across release and restart",
  async (failure) => {
    using db = temporaryDatabase();
    const f = configure(db.path);
    const dependencyRetention = {
      id: owner,
      remove: (): Promise<"removed"> => Promise.resolve("removed"),
    };
    const service = await createNodeService({ ...f.deps, dependencyRetention });
    class UncertainExposure extends FakeDependencyPreparer {
      override async expose(views: DependencyViews | null): Promise<void> {
        await super.expose(views);
        if (failure === "exposure") throw new Error("slot must be retired: synthetic exposure");
      }
    }
    const fake = preparer(f, new UncertainExposure());
    try {
      const active = await lease(service, f);
      await ready(service, active);
      const preparing = await exchange(service, active, "prepare", prepareArgs);
      if (failure === "exposure") refused(preparing, "unavailable");
      else expect(preparing.sshExit).toBe(0);
      f.controls.failCleanup = failure === "cleanup";
      await stopped(service, f, active.leaseId);
      expect(await collect(service, 0)).toEqual({ status: "complete", removed: 0, deferred: 0 });
    } finally {
      await service.close();
    }
    f.base.state.now += 10_000;
    const reopened = await createNodeService({ ...f.deps, dependencyRetention });
    try {
      expect(await collect(reopened, 0)).toEqual({ status: "complete", removed: 0, deferred: 0 });
      expect(fake.tuples).toHaveLength(1);
      const [prepared] = fake.tuples;
      if (prepared === undefined) throw new Error("Expected the prepared tuple");
      expect(entry(db.path, prepared)).toMatchObject(prepared);
    } finally {
      await reopened.close();
    }
  },
);
