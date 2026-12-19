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
import { lease, ready, setup } from "./node-service-fixture.js";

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
