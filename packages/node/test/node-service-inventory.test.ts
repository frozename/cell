import type { IsolationBackend } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import {
  type AdmissionCatalogue,
  createNodeService,
  type NodeServiceDependencies,
} from "../src/index.js";
import { selectedClass } from "./admission-fixtures.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, lease, ready, setup } from "./node-service-fixture.js";

function inventoryDeps(
  deps: NodeServiceDependencies,
  list: () => Promise<ReadonlySet<string>>,
  other?: NonNullable<IsolationBackend["listLiveLeaseIds"]>,
): NodeServiceDependencies {
  const { liveLeaseIds: _lister, ...defaults } = deps;
  const backend = deps.resolveBackend("linux-container", selectedClass.id);
  if (backend === undefined) throw new Error("Missing fake backend");
  const primary = { ...backend, listLiveLeaseIds: list };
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

// Kills: taking only one backend's inventory or applying a partial union when another backend rejects.
test("only a complete union can free orphan slots", async () => {
  await using f = await setup();
  const original = await lease(f.service, f);
  await ready(f.service, original);
  const { leaseId } = original;
  let broken = true;
  const node = await createNodeService(
    inventoryDeps(
      f.deps,
      () => Promise.resolve(new Set<string>()),
      () =>
        broken
          ? Promise.reject(new Error("inventory failed"))
          : Promise.resolve(new Set([leaseId])),
    ),
  );
  try {
    let failure: unknown;
    try {
      await node.control.sweep();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ message: "inventory failed" });
    const other = { ...acquireInput, client: "other" };
    const acquire = async (): Promise<unknown> =>
      data(await node.control.acquire(f.base.auth(other, { client: other.client })));
    expect(await acquire()).toMatchObject({ ok: false, reason: "ConcurrencyCap" });
    broken = false;
    await node.control.sweep();
    expect(await acquire()).toMatchObject({ ok: false, reason: "ConcurrencyCap" });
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
    const deps = inventoryDeps(
      f.deps,
      () => Promise.resolve(new Set()),
      () => Promise.resolve("unsupported"),
    );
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
