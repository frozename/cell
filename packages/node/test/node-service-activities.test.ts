import type { IsolationBackend } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { createControlPlaneWithStore } from "../src/control-plane/compose.js";
import { idleNeutralVerbs } from "../src/data-plane/policy.js";
import { type AdmissionCatalogue, createNodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { Activities } from "../src/node-service/activities.js";
import { createLeaseStoreAdapter } from "../src/node-service/lease-store-adapter.js";
import { RuntimeRegistry } from "../src/node-service/runtime-registry.js";
import { catalogue, selectedClass } from "./admission-fixtures.js";
import { acquireInput, data, internal } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, ready, refused, run, setup } from "./node-service-fixture.js";

// Kills: inserting a new invocation ID before denying a competing live exec.
test("a competing exec with a new ID is refused without consuming its ID", async () => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  const hold = Promise.withResolvers<undefined>();
  f.controls.spawnHold = hold;
  const live = run(f.service, grant, "live");
  try {
    expect(await Promise.race([f.controls.spawned.promise, live])).toBeUndefined();
    refused(await run(f.service, grant, "competing"), "unavailable");
    using db = new Database(f.path);
    expect(db.query("SELECT execId FROM exec_ids WHERE leaseId = ?").all(grant.leaseId)).toEqual([
      { execId: "live" },
    ]);
  } finally {
    hold.resolve(undefined);
    await live;
  }
  expect((await live).sshExit).toBe(7);
});

// Kills: exclusive-count-ignored, before the admitted exec has entered the runtime or invalidated readiness.
test("an admitted exec reserves exclusivity before runtime entry", async () => {
  using database = temporaryDatabase();
  const { deps, base } = configure(database.path);
  const store = new LeaseStore(database.path, () => base.state.now);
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
  const adapter = createLeaseStoreAdapter(
    deps,
    store,
    registry,
    activities,
    transitions,
    new AbortController().signal,
  );
  try {
    await store.recoverWorkspaces(() => undefined);
    const grant = data(await plane.acquire(base.auth(acquireInput)));
    if (!grant.ok) throw new Error(grant.reason);
    const runtime = registry.get(grant.leaseId);
    if (runtime === undefined) throw new Error("missing lease runtime");
    const plan = await runtime.syncPlan([]);
    if (!plan.ok) throw new Error("workspace plan not available");
    expect(
      await runtime.syncApply({ planId: plan.reply.planId, bytes: 1024, entries: [] }),
    ).toMatchObject({
      ok: true,
    });
    const operation = {
      leaseId: grant.leaseId,
      clientId: acquireInput.client,
      exclusive: true,
      requiresReadyWorkspace: true,
    };
    const live = adapter.begin({ ...operation, execId: "live" }, () => undefined);
    if (!live.ok) throw new Error("first exec was not admitted");
    try {
      expect(runtime.isReady()).toBe(true);
      expect(runtime.isBusy()).toBe(false);
      expect(adapter.begin({ ...operation, execId: "competing" }, () => undefined)).toEqual({
        ok: false,
        code: "unavailable",
      });
      using db = new Database(database.path);
      expect(db.query("SELECT execId FROM exec_ids WHERE leaseId = ?").all(grant.leaseId)).toEqual([
        { execId: "live" },
      ]);
    } finally {
      live.finish(false);
    }
  } finally {
    await plane.close();
    await registry.close();
    store.close();
  }
});

// Kills: close-no-join, by holding GC beyond runtime teardown and keeping SQLite open through release.
test("close waits for an admitted GC measurement to finish", async () => {
  await using f = await setup();
  f.maintenance.add("client");
  const old = await lease(f.service, f);
  await f.service.control.release(f.base.auth({ leaseId: old.leaseId }));
  const caller = await lease(f.service, f);
  const measured = Promise.withResolvers<string>();
  const allowMeasurement = Promise.withResolvers<undefined>();
  f.controls.onMeasure = (id): Promise<undefined> => {
    measured.resolve(id);
    return allowMeasurement.promise;
  };
  const gc = exchange(f.service, caller, "gc");
  let closing: Promise<void> | undefined;
  try {
    expect(await Promise.race([measured.promise, gc])).toBe(old.leaseId);
    closing = f.service.close();
    const first = await Promise.race([closing.then(() => "closed"), Bun.sleep(0)]);
    expect(first).toBeUndefined();
    expect(f.controls.cleanups).toEqual([old.leaseId, caller.leaseId]);
  } finally {
    allowMeasurement.resolve(undefined);
    await closing;
  }
  refused(await gc, "lease_invalid");
  expect(f.controls.removals).toEqual([]);
});

// Kills: begin-ignores-closing, by rejecting before consulting the store or authorization.
test("the lease adapter refuses a begin after shutdown starts", () => {
  using db = temporaryDatabase();
  const { deps, base } = configure(db.path);
  const store = new LeaseStore(db.path, () => base.state.now);
  const closing = new AbortController();
  const activities = new Activities();
  const registry = new RuntimeRegistry(deps, store, new Set(), () => undefined, "off");
  const adapter = createLeaseStoreAdapter(
    deps,
    store,
    registry,
    activities,
    () => undefined,
    closing.signal,
  );
  try {
    closing.abort();
    const result = adapter.begin(
      { leaseId: "lease", clientId: "client", exclusive: false, requiresReadyWorkspace: false },
      () => "grant",
    );
    expect(result).toEqual({ ok: false, code: "unavailable" });
  } finally {
    store.close();
  }
});

// Kills: creation-cleanup-unproven, or deleting an entry without cleanup proof so sweep claims it is clean.
test("uncertain creation cleanup retires the slot and remains pending through release and sweep", async () => {
  await using f = await setup();
  f.controls.failCreate = true;
  expect(await f.service.control.acquire(f.base.auth(acquireInput))).toEqual(internal);
  const [failed] = data(await f.service.control.list(f.base.auth({})));
  if (failed === undefined) throw new Error("missing failed grant");
  expect(failed.state).toBe("released");
  expect(data(await f.service.control.release(f.base.auth({ leaseId: failed.leaseId })))).toEqual({
    released: true,
  });
  await f.service.control.sweep();
  using db = new Database(f.path);
  expect(db.query("SELECT cleanupPending FROM leases WHERE id = ?").get(failed.leaseId)).toEqual({
    cleanupPending: 1,
  });
  expect(db.query("SELECT reason FROM retired").all()).toEqual([
    { reason: "Lease creation cleanup could not be proven" },
  ]);
  expect(
    db.query("SELECT kind FROM events WHERE leaseId = ? ORDER BY id").all(failed.leaseId),
  ).toEqual([{ kind: "acquire" }, { kind: "release" }, { kind: "retire" }]);
  expect(f.controls.cleanups).toEqual([]);
});

// Kills: canserve-ignores-retired, by probing an active lease after its runtime has retired.
test("a retired runtime cannot serve probe or exclusive verbs", async () => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  f.controls.failStop = true;
  refused(await run(f.service, grant), "unavailable");
  refused(await exchange(f.service, grant, "probe"), "unavailable");
  refused(await exchange(f.service, grant, "sync-plan", { manifest: [] }), "unavailable");
  refused(await run(f.service, grant, "after-retirement"), "unavailable");
  expect((await exchange(f.service, grant, "hello")).sshExit).toBe(0);
});

// Kills: version-refreshes-idle, by advancing the clock between grant and successful version.
test("version leaves persisted idle time unchanged", async () => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  const grantedAt = f.base.state.now;
  f.base.state.now += 10;
  expect((await exchange(f.service, grant, "version")).sshExit).toBe(0);
  using db = new Database(f.path);
  expect(
    db.query("SELECT lastActivityS, busy FROM leases WHERE id = ?").get(grant.leaseId),
  ).toEqual({
    lastActivityS: grantedAt,
    busy: 0,
  });
});

// Kills: dropping signal from the idle-neutral policy before the signal handler lands.
test("signal is classified as idle neutral", () => {
  expect(idleNeutralVerbs.signal).toBe(true);
});

// Kills: catalogue-ignores-createWorkspace, by keeping createLease on a nonprovisionable flavour.
test("offer filters out a backend that has createLease but lacks createWorkspace", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const linux = f.deps.resolveBackend("linux-container", selectedClass.id);
  if (linux?.createLease === undefined) throw new Error("missing fixture backend");
  const createLease = linux.createLease.bind(linux);
  f.deps.resolveBackend = (flavour): IsolationBackend =>
    flavour === "linux-container"
      ? linux
      : { flavour, probe: linux.probe.bind(linux), createLease };
  f.deps.admission.catalogue = (): AdmissionCatalogue => ({
    ...catalogue(),
    classes: [{ ...selectedClass, flavours: ["linux-container", "darwin-native"] }],
    flavours: [...catalogue().flavours, { flavour: "darwin-native", bun: ["1.4.3"] }],
  });
  const service = await createNodeService(f.deps);
  try {
    const offer = data(await service.control.offer(f.base.auth({})));
    expect(offer.classes).toMatchObject([{ flavours: ["linux-container"] }]);
    expect(offer.flavours).toEqual(["linux-container"]);
  } finally {
    await service.close();
  }
});
