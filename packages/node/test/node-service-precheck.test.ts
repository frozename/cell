import type { LeaseRuntime } from "@cell/executor";

import { expect, test } from "bun:test";

import type { DataPlaneLeaseStore, DataPlaneOperation } from "../src/data-plane/types.js";

import { createControlPlaneWithStore } from "../src/control-plane/compose.js";
import { LeaseStore } from "../src/lease-store.js";
import { Activities } from "../src/node-service/activities.js";
import { createLeaseStoreAdapter } from "../src/node-service/lease-store-adapter.js";
import { RuntimeRegistry } from "../src/node-service/runtime-registry.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";

type Harness = {
  readonly adapter: DataPlaneLeaseStore;
  readonly runtime: LeaseRuntime;
  readonly closing: AbortController;
  readonly operation: DataPlaneOperation;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
};

// The real adapter over a real registry and lease store, as createNodeService builds it.
async function harness(path: string): Promise<Harness> {
  const { deps, base } = configure(path);
  const store = new LeaseStore(path, () => base.state.now);
  const activities = new Activities();
  const registry = new RuntimeRegistry(
    deps,
    store,
    new Set(),
    activities.abort.bind(activities),
    "off",
  );
  const { plane, transitions } = createControlPlaneWithStore(
    { ...deps, units: registry.units },
    store,
  );
  const closing = new AbortController();
  const dispose = async (): Promise<void> => {
    await plane.close();
    await registry.close();
    store.close();
  };
  try {
    await store.recoverWorkspaces(() => undefined);
    const grant = data(await plane.acquire(base.auth(acquireInput)));
    if (!grant.ok) throw new Error(grant.reason);
    const runtime = registry.get(grant.leaseId);
    if (runtime === undefined) throw new Error("missing lease runtime");
    return {
      adapter: createLeaseStoreAdapter(
        deps,
        store,
        registry,
        activities,
        transitions,
        closing.signal,
      ),
      runtime,
      closing,
      operation: {
        leaseId: grant.leaseId,
        clientId: acquireInput.client,
        exclusive: true,
        requiresReadyWorkspace: false,
      },
      [Symbol.asyncDispose]: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function plan(runtime: LeaseRuntime): Promise<string> {
  const planned = await runtime.syncPlan([]);
  if (!planned.ok) throw new Error("workspace plan not available");
  return planned.reply.planId;
}

// Kills: a precheck that always allows, rejects every plan, or consults a stale plan table instead of LeaseRuntime.hasSyncPlan.
test("the real precheck allows the planned id, rejects an unknown one, and the plan still applies", async () => {
  using database = temporaryDatabase();
  await using h = await harness(database.path);
  const planId = await plan(h.runtime);
  expect(h.adapter.precheck(h.operation, planId)).toBeUndefined();
  expect(h.adapter.precheck(h.operation, `${planId}-unknown`)).toBe("reject");
  expect(await h.runtime.syncApply({ planId, bytes: 1024, entries: [] })).toMatchObject({
    ok: true,
  });
});

// Kills: a precheck that answers "reject" or undefined while an exclusive activity holds the lease, or one that checks the plan before availability.
test("the real precheck reports unavailable while an exclusive activity holds the workspace", async () => {
  using database = temporaryDatabase();
  await using h = await harness(database.path);
  const planId = await plan(h.runtime);
  const held = h.adapter.begin(h.operation, () => undefined);
  if (!held.ok) throw new Error("exclusive activity was not admitted");
  try {
    expect(h.adapter.precheck(h.operation, planId)).toBe("unavailable");
    expect(h.adapter.precheck(h.operation, `${planId}-unknown`)).toBe("unavailable");
  } finally {
    held.finish(false);
  }
  expect(h.adapter.precheck(h.operation, planId)).toBeUndefined();
});

// Kills: dropping the closing check from the real precheck, which would read a body for a node that is shutting down.
test("the real precheck reports unavailable once the node is closing", async () => {
  using database = temporaryDatabase();
  await using h = await harness(database.path);
  const planId = await plan(h.runtime);
  h.closing.abort();
  expect(h.adapter.precheck(h.operation, planId)).toBe("unavailable");
});
