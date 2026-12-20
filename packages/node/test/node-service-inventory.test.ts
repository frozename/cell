import type { IsolationBackend } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import {
  type AdmissionCatalogue,
  createNodeService,
  type NodeServiceDependencies,
} from "../src/index.js";
import { selectedClass } from "./admission-fixtures.js";
import { acquireInput } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, lease, ready, setup } from "./node-service-fixture.js";

function inventoryDeps(
  deps: NodeServiceDependencies,
  list: () => Promise<ReadonlySet<string> | "unsupported">,
  other?: NonNullable<IsolationBackend["listLiveLeaseIds"]>,
  reclaim?: () => Promise<void>,
): NodeServiceDependencies {
  const { liveLeaseIds: _lister, ...defaults } = deps;
  const backend = deps.resolveBackend("linux-container", selectedClass.id);
  if (backend === undefined) throw new Error("Missing fake backend");
  const primary = {
    ...backend,
    listLiveLeaseIds: list,
    ...(reclaim === undefined ? {} : { reclaimOrphanedUnits: reclaim }),
  };
  const secondary: IsolationBackend | undefined =
    other === undefined ? undefined : { ...backend, listLiveLeaseIds: other };
  return {
    ...defaults,
    admission: {
      ...deps.admission,
      catalogue: (): AdmissionCatalogue => {
        const catalogue = deps.admission.catalogue();
        return secondary === undefined
          ? catalogue
          : { ...catalogue, classes: [...catalogue.classes, { ...selectedClass, id: "other" }] };
      },
    },
    resolveBackend: (_flavour, classId) => (classId === "other" ? secondary : primary),
  };
}

// Kills: listing only at startup or applying the inventory to units started by this service.
test("sweep frees an orphan slot when the backend no longer lists its unit", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  const live = new Set([original.leaseId]);
  let listings = 0;
  const node = await createNodeService(
    inventoryDeps(f.deps, (): Promise<ReadonlySet<string>> => {
      listings++;
      return Promise.resolve(new Set(live));
    }),
  );
  try {
    expect(listings).toBe(1);
    using db = new Database(f.path);
    const row = db.query("SELECT state, reason, cleanupPending FROM leases WHERE id = ?");
    await node.control.sweep();
    expect(row.get(original.leaseId)).toEqual({ state: "active", reason: null, cleanupPending: 0 });
    live.clear();
    await node.control.sweep();
    expect(row.get(original.leaseId)).toEqual({
      state: "expired",
      reason: "unit_missing",
      cleanupPending: 0,
    });
    const replacement = await lease(node, f);
    await node.control.sweep();
    expect(row.get(replacement.leaseId)).toEqual({
      state: "active",
      reason: null,
      cleanupPending: 0,
    });
  } finally {
    await node.close();
  }
});

// Kills: dropping complete backend listings from startup telemetry or counting a listed active lease as unmatched.
test("startup counts only unmatched units from a complete backend listing", async (): Promise<void> => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  const unmatched = "b".repeat(32);
  const node = await createNodeService(
    inventoryDeps(f.deps, (): Promise<ReadonlySet<string>> =>
      Promise.resolve(new Set([original.leaseId, unmatched])),
    ),
  );
  try {
    using db = new Database(f.path);
    expect(db.query("SELECT state FROM leases WHERE id = ?").get(original.leaseId)).toEqual({
      state: "active",
    });
    expect(node.snapshot().counters.orphanUnits).toBe(1);
  } finally {
    await node.close();
  }
});

// Kills: letting an unrelated backend's failed inventory make the lease owner's complete
// inventory inconclusive.
test("an unrelated backend failure does not block a complete owner inventory", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  const node = await createNodeService(
    inventoryDeps(
      f.deps,
      () => Promise.resolve(new Set<string>()),
      () => Promise.reject(new Error("inventory failed")),
    ),
  );
  try {
    await node.control.sweep();
    using db = new Database(f.path);
    expect(
      db
        .query("SELECT state, reason, cleanupPending FROM leases WHERE id = ?")
        .get(original.leaseId),
    ).toEqual({ state: "expired", reason: "unit_missing", cleanupPending: 0 });
  } finally {
    await node.close();
  }
});

// Kills: treating an unsupported inventory as empty or ignoring an authoritative embedder override.
test.each([false, true])(
  "unsupported inventories preserve orphans unless overridden (%s)",
  async (override) => {
    await using f = await setup();
    const original = await lease(f.service, f);
    await ready(f.service, original);
    const deps = inventoryDeps(f.deps, () => Promise.resolve("unsupported"));
    if (override) deps.liveLeaseIds = (): ReadonlySet<string> => new Set();
    const node = await createNodeService(deps);
    try {
      await node.control.sweep();
      using db = new Database(f.path);
      expect(
        db.query("SELECT state, cleanupPending FROM leases WHERE id = ?").get(original.leaseId),
      ).toEqual({ state: override ? "expired" : "active", cleanupPending: 0 });
    } finally {
      await node.close();
    }
  },
);

// Kills: reporting backend inventory before startup reclamation, so a fetch-only leftover keeps
// the lease live and blocks the slot needed to reach the lazy dependency sweep.
test("startup orphan reclamation runs before backend inventory is applied", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  let reclaimed = false;
  const node = await createNodeService(
    inventoryDeps(
      f.deps,
      () => Promise.resolve(reclaimed ? new Set<string>() : new Set([original.leaseId])),
      undefined,
      () => {
        reclaimed = true;
        return Promise.resolve();
      },
    ),
  );
  try {
    expect(reclaimed).toBe(true);
    using db = new Database(f.path);
    expect(
      db
        .query("SELECT state, reason, cleanupPending FROM leases WHERE id = ?")
        .get(original.leaseId),
    ).toEqual({ state: "expired", reason: "unit_missing", cleanupPending: 0 });
  } finally {
    await node.close();
  }
});

// Kills: accepting inventory evidence from a backend whose startup orphan reclamation failed.
test("startup orphan reclamation failure keeps the owner inventory inconclusive", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  const node = await createNodeService(
    inventoryDeps(
      f.deps,
      () => Promise.resolve(new Set<string>()),
      undefined,
      () => Promise.reject(new Error("orphan removal failed")),
    ),
  );
  try {
    using db = new Database(f.path);
    expect(
      db.query("SELECT state, cleanupPending FROM leases WHERE id = ?").get(original.leaseId),
    ).toEqual({ state: "active", cleanupPending: 0 });
  } finally {
    await node.close();
  }
});

// Kills: retrying a failed startup orphan reclamation only after a process restart, leaving a
// fetch-only leftover counted as live and its slot reserved forever.
test("a later sweep retries failed startup orphan reclamation", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  let reclaims = 0;
  let cleared = false;
  let postReclaimListings = 0;
  const node = await createNodeService(
    inventoryDeps(
      f.deps,
      () => {
        if (!cleared) return Promise.resolve(new Set([original.leaseId]));
        postReclaimListings++;
        return Promise.resolve(
          postReclaimListings === 1 ? new Set([original.leaseId]) : new Set<string>(),
        );
      },
      undefined,
      () => {
        reclaims++;
        if (reclaims === 1) return Promise.reject(new Error("orphan removal timed out"));
        cleared = true;
        return Promise.resolve();
      },
    ),
  );
  try {
    expect(reclaims).toBe(1);
    using db = new Database(f.path);
    const row = db.query("SELECT state, reason, cleanupPending FROM leases WHERE id = ?");
    expect(row.get(original.leaseId)).toEqual({ state: "active", reason: null, cleanupPending: 0 });
    await node.control.sweep();
    expect(reclaims).toBe(2);
    expect(row.get(original.leaseId)).toEqual({ state: "active", reason: null, cleanupPending: 0 });
    await node.control.sweep();
    expect(reclaims).toBe(2);
    expect(row.get(original.leaseId)).toEqual({
      state: "expired",
      reason: "unit_missing",
      cleanupPending: 0,
    });
    const replacement = await lease(node, f);
    expect(row.get(replacement.leaseId)).toEqual({
      state: "active",
      reason: null,
      cleanupPending: 0,
    });
  } finally {
    await node.close();
  }
});

// Kills: letting one orphan's backend resolution error escape startup reconciliation instead
// of making only that lease's evidence inconclusive.
test("a backend resolution failure keeps the orphan reserved at startup", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  using db = new Database(f.path);
  db.run("UPDATE leases SET class = ? WHERE id = ?", ["retired", original.leaseId]);
  const deps = inventoryDeps(f.deps, () => Promise.resolve(new Set<string>()));
  const beforeResolution = { ...deps };
  let resolutionFailed = false;
  deps.resolveBackend = (flavour, classId): IsolationBackend | undefined => {
    if (classId === "retired" && !resolutionFailed) {
      resolutionFailed = true;
      throw new Error("retired isolation class");
    }
    return beforeResolution.resolveBackend(flavour, classId);
  };
  const started = await createNodeService(deps).then(
    (service) => ({ ok: true as const, service }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  expect(started.ok).toBe(true);
  if (!started.ok) throw started.error;
  const node = started.service;
  try {
    expect(
      db.query("SELECT state, cleanupPending FROM leases WHERE id = ?").get(original.leaseId),
    ).toEqual({ state: "active", cleanupPending: 0 });
  } finally {
    await node.close();
  }
});

// Kills: awaiting a backend listing without a bound, so a stuck inventory wedges node startup
// and the serial sweep loop.
test("backend inventory discovery is bounded during startup", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  const gate = Promise.withResolvers<ReadonlySet<string>>();
  const deps = inventoryDeps(f.deps, () => gate.promise);
  const starting = createNodeService({ ...deps, inventoryTimeoutMs: 20 });
  const outcome = await Promise.race([
    starting.then(
      () => "started",
      () => "failed",
    ),
    Bun.sleep(500).then(() => "stuck"),
  ]);
  gate.resolve(new Set([original.leaseId]));
  const node = await starting;
  try {
    expect(outcome).toBe("started");
    using db = new Database(f.path);
    expect(
      db.query("SELECT state, cleanupPending FROM leases WHERE id = ?").get(original.leaseId),
    ).toEqual({ state: "active", cleanupPending: 0 });
  } finally {
    await node.close();
  }
});

// Kills: treating a timed-out backend listing as an empty inventory, or awaiting it without a
// bound, so a stuck sweep either retires a lease whose unit may still exist or wedges the loop.
test("a timed-out sweep listing fails closed and deletes nothing", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  const hung = Promise.withResolvers<ReadonlySet<string>>();
  const listings: (() => Promise<ReadonlySet<string>>)[] = [
    (): Promise<ReadonlySet<string>> => Promise.resolve(new Set([original.leaseId])),
    (): Promise<ReadonlySet<string>> => hung.promise,
    (): Promise<ReadonlySet<string>> => Promise.resolve(new Set<string>()),
  ];
  let calls = 0;
  const node = await createNodeService({
    ...inventoryDeps(f.deps, (): Promise<ReadonlySet<string>> => {
      const listing = listings[Math.min(calls++, listings.length - 1)];
      if (listing === undefined) throw new Error("missing fake listing");
      return listing();
    }),
    inventoryTimeoutMs: 20,
  });
  try {
    using db = new Database(f.path);
    const row = db.query("SELECT state, reason, cleanupPending FROM leases WHERE id = ?");
    const active = { state: "active", reason: null, cleanupPending: 0 };
    expect(row.get(original.leaseId)).toEqual(active);
    const outcome = await Promise.race([
      node.control.sweep().then(
        () => "settled",
        () => "settled",
      ),
      Bun.sleep(500).then(() => "stuck"),
    ]);
    expect(outcome).toBe("settled");
    expect(calls).toBe(2);
    expect(row.get(original.leaseId)).toEqual(active);
    hung.resolve(new Set<string>());
    await Bun.sleep(0);
    expect(row.get(original.leaseId)).toEqual(active);
    await node.control.sweep();
    expect(calls).toBe(3);
    expect(row.get(original.leaseId)).toEqual({
      state: "expired",
      reason: "unit_missing",
      cleanupPending: 0,
    });
  } finally {
    hung.resolve(new Set<string>());
    await node.close();
  }
});

type TwoSlotNode = ReturnType<typeof configure> & {
  service: Awaited<ReturnType<typeof createNodeService>>;
  path: string;
  close(): Promise<void>;
};

async function twoSlotNode(): Promise<TwoSlotNode> {
  const db = temporaryDatabase();
  try {
    const config = configure(db.path);
    config.deps.admission.poolTotals.slots = 2;
    let slot = 0;
    config.deps.admission.selectSlot = (): string => `slot-${String(++slot)}`;
    const service = await createNodeService(config.deps);
    return {
      ...config,
      service,
      path: db.path,
      async close(): Promise<void> {
        await service.close();
        db[Symbol.dispose]();
      },
    };
  } catch (error) {
    db[Symbol.dispose]();
    throw error;
  }
}

// Kills: reconciling a grant whose create was never confirmed against an inventory taken inside
// the create settle window.
test("an unconfirmed create stays reserved until its settle window ends", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  using db = new Database(f.path);
  db.run("UPDATE leases SET execVerbs = NULL WHERE id = ?", [original.leaseId]);
  f.deps.unconfirmedGraceS = 3;
  const node = await createNodeService(
    inventoryDeps(f.deps, () => Promise.resolve(new Set<string>())),
  );
  try {
    const row = db.query("SELECT state, cleanupPending FROM leases WHERE id = ?");
    expect(row.get(original.leaseId)).toEqual({ state: "active", cleanupPending: 0 });
    f.base.state.now += 2;
    await node.control.sweep();
    expect(row.get(original.leaseId)).toEqual({ state: "active", cleanupPending: 0 });
    f.base.state.now += 1;
    await node.control.sweep();
    expect(row.get(original.leaseId)).toEqual({ state: "released", cleanupPending: 0 });
  } finally {
    await node.close();
  }
});

// Kills: checking the settle window when the listing returns instead of when the absence was
// observed, so an in-flight create can publish after a stale empty snapshot.
test("an in-flight unconfirmed create is fenced at the observation time", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  using db = new Database(f.path);
  db.run("UPDATE leases SET execVerbs = NULL WHERE id = ?", [original.leaseId]);
  f.deps.unconfirmedGraceS = 3;
  const gate = Promise.withResolvers<ReadonlySet<string>>();
  const started = Promise.withResolvers<undefined>();
  let listings = 0;
  const node = await createNodeService(
    inventoryDeps(f.deps, (): Promise<ReadonlySet<string>> => {
      listings++;
      if (listings === 1) return Promise.resolve(new Set([original.leaseId]));
      started.resolve(undefined);
      return gate.promise;
    }),
  );
  try {
    const sweeping = node.control.sweep();
    await started.promise;
    f.base.state.now += 3;
    gate.resolve(new Set<string>());
    await sweeping;
    const row = db.query("SELECT state, cleanupPending FROM leases WHERE id = ?");
    expect(row.get(original.leaseId)).toEqual({ state: "active", cleanupPending: 0 });
    await node.control.sweep();
    expect(row.get(original.leaseId)).toEqual({ state: "released", cleanupPending: 0 });
  } finally {
    gate.resolve(new Set([original.leaseId]));
    await node.close();
  }
});

// Kills: fencing only a lease's first create, so a dependency-exposure replacement can publish
// after its slot has been freed.
test("a recently replaced unit stays fenced until its settle window ends", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  f.deps.unconfirmedGraceS = 5;
  f.base.state.now += 3;
  using db = new Database(f.path);
  db.run("UPDATE leases SET unitReplacementAtS = ? WHERE id = ?", [
    f.base.state.now,
    original.leaseId,
  ]);
  const node = await createNodeService(
    inventoryDeps(f.deps, () => Promise.resolve(new Set<string>())),
  );
  try {
    const row = db.query("SELECT state, cleanupPending FROM leases WHERE id = ?");
    expect(row.get(original.leaseId)).toEqual({ state: "active", cleanupPending: 0 });
    f.base.state.now += 4;
    await node.control.sweep();
    expect(row.get(original.leaseId)).toEqual({ state: "active", cleanupPending: 0 });
    f.base.state.now += 1;
    await node.control.sweep();
    expect(row.get(original.leaseId)).toEqual({ state: "expired", cleanupPending: 0 });
  } finally {
    await node.close();
  }
});

// Kills: dropping the durable replacement fence while threading it from the runtime registry
// through LeaseRuntime to the backend.
test("lease runtime gives the backend a durable replacement fence", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  const [options] = f.controls.leaseOptions;
  expect(options).toBeDefined();
  if (options === undefined) throw new Error("missing create lease options");
  expect(typeof options.beforeUnitReplacement).toBe("function");
  if (options.beforeUnitReplacement === undefined) throw new Error("missing replacement fence");
  options.beforeUnitReplacement();
  using db = new Database(f.path);
  expect(
    db.query("SELECT unitReplacementAtS FROM leases WHERE id = ?").get(original.leaseId),
  ).toEqual({ unitReplacementAtS: f.base.state.now });
});

// Kills: inventorying the raw catalogue rather than the provisionable catalogue, so a pending
// backend without create methods blocks every orphan reconciliation.
test("a filtered-out non-provisioning backend does not block orphan reconciliation", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  const { liveLeaseIds: _lister, ...defaults } = f.deps;
  const backend = f.deps.resolveBackend("linux-container", selectedClass.id);
  if (backend === undefined) throw new Error("Missing fake backend");
  let pendingListings = 0;
  const pending: IsolationBackend = {
    flavour: "darwin-native",
    listLiveLeaseIds: (): Promise<"unsupported"> => {
      pendingListings++;
      return Promise.resolve("unsupported");
    },
    probe: () => Promise.resolve({ available: false, detail: "pending" }),
  };
  const node = await createNodeService({
    ...defaults,
    admission: {
      ...f.deps.admission,
      catalogue: (): AdmissionCatalogue => ({
        ...f.deps.admission.catalogue(),
        classes: [
          {
            ...selectedClass,
            flavours: ["linux-container", "darwin-native"] as (typeof selectedClass)["flavours"],
          },
        ],
        flavours: [
          ...f.deps.admission.catalogue().flavours,
          { flavour: "darwin-native", bun: ["1.4.3"] },
        ],
      }),
    },
    resolveBackend: (flavour, _classId) =>
      flavour === "darwin-native"
        ? pending
        : flavour === backend.flavour
          ? {
              ...backend,
              listLiveLeaseIds: (): Promise<ReadonlySet<string>> =>
                Promise.resolve(new Set<string>()),
            }
          : undefined,
  });
  try {
    await node.control.sweep();
    using db = new Database(f.path);
    expect(
      db.query("SELECT state, cleanupPending FROM leases WHERE id = ?").get(original.leaseId),
    ).toEqual({ state: "expired", cleanupPending: 0 });
    expect(pendingListings).toBe(0);
  } finally {
    await node.close();
  }
});

// Kills: awaiting backend discovery before starting ordinary expiry and teardown.
test("ordinary expiry teardown runs while backend inventory is still pending", async () => {
  const initial = await twoSlotNode();
  const gate = Promise.withResolvers<ReadonlySet<string>>();
  const started = Promise.withResolvers<undefined>();
  let listings = 0;
  try {
    const orphan = await lease(initial.service, initial);
    const node = await createNodeService(
      inventoryDeps(initial.deps, (): Promise<ReadonlySet<string>> => {
        listings++;
        if (listings === 1) return Promise.resolve(new Set([orphan.leaseId]));
        started.resolve(undefined);
        return gate.promise;
      }),
    );
    try {
      const expiring = await lease(node, initial, { ...acquireInput, client: "other" });
      initial.base.state.now += 61;
      const sweeping = node.control.sweep();
      await started.promise;
      for (
        let attempt = 0;
        attempt < 400 && !initial.controls.cleanups.includes(expiring.leaseId);
        attempt++
      )
        await Bun.sleep(5);
      expect(initial.controls.cleanups).toContain(expiring.leaseId);
      gate.resolve(new Set([orphan.leaseId]));
      await sweeping;
    } finally {
      gate.resolve(new Set([orphan.leaseId]));
      await node.close();
    }
  } finally {
    await initial.close();
  }
});

// Kills: applying a stale backend inventory to a grant created after the orphan set was captured.
test("a grant created during listing is not reconciled against that listing", async () => {
  const initial = await twoSlotNode();
  const gate = Promise.withResolvers<ReadonlySet<string>>();
  const started = Promise.withResolvers<undefined>();
  let listings = 0;
  try {
    const orphan = await lease(initial.service, initial);
    const node = await createNodeService(
      inventoryDeps(initial.deps, (): Promise<ReadonlySet<string>> => {
        listings++;
        if (listings === 1) return Promise.resolve(new Set([orphan.leaseId]));
        started.resolve(undefined);
        return gate.promise;
      }),
    );
    try {
      const sweeping = node.control.sweep();
      await started.promise;
      const granted = await lease(node, initial, { ...acquireInput, client: "other" });
      gate.resolve(new Set([orphan.leaseId]));
      await sweeping;
      using db = new Database(initial.path);
      expect(
        db.query("SELECT state, cleanupPending FROM leases WHERE id = ?").get(granted.leaseId),
      ).toEqual({ state: "active", cleanupPending: 0 });
    } finally {
      gate.resolve(new Set([orphan.leaseId]));
      await node.close();
    }
  } finally {
    await initial.close();
  }
});
