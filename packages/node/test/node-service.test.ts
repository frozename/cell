import { HelloResponseSchema, SyncPlanResponseSchema } from "@cell/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { type AdmissionCatalogue, createNodeService, type NodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { catalogue, selectedClass } from "./admission-fixtures.js";
import { acquireInput, data, internal } from "./control-fixtures.js";
import { FakeDependencyPreparer } from "./dependency-fakes.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, ready, refused, run, setup } from "./node-service-fixture.js";

function status(db: Database, id: string): unknown {
  return db
    .query("SELECT state, busy, lastActivityS, cleanupPending FROM leases WHERE id = ?")
    .get(id);
}

// Kills: reopening the shared store, using epoch seconds as runtime milliseconds, bypassing persisted readiness or losing raw child stdin.
test("one store backs acquire, workspace sync, execution and release", async () => {
  await using f = await setup();
  const granted = await lease(f.service, f);
  expect(f.base.state.restarts).toBe(1);
  expect(granted.expiresAt).toBe(f.base.state.now + selectedClass.maxTtlS);
  expect(f.controls.roots).toEqual([`/workspace/${granted.leaseId}`]);
  refused(await run(f.service, granted), "unavailable");
  using db = new Database(f.path);
  expect(db.query("SELECT * FROM exec_ids").all()).toEqual([]);
  await ready(f.service, granted);
  f.base.state.now += 2;
  const invocation = await run(f.service, granted);
  expect(invocation.sshExit).toBe(7);
  expect(invocation.stderr).toMatch(/^@@SANDBOX-RC 7 .* 0 0@@\n$/);
  expect([...invocation.stdout]).toEqual([0, 1, 254, 255]);
  expect(f.controls.received).toEqual([[0, 1, 254, 255]]);
  expect(status(db, granted.leaseId)).toMatchObject({ lastActivityS: f.base.state.now, busy: 0 });
  expect(data(await f.service.control.release(f.base.auth({ leaseId: granted.leaseId })))).toEqual({
    released: true,
  });
  expect(f.controls.cleanups).toEqual([granted.leaseId]);
  expect(status(db, granted.leaseId)).toMatchObject({ state: "released", cleanupPending: 0 });
  refused(await run(f.service, granted, "another"), "lease_invalid");
});

// Kills: replay limited to one spelling, forgotten on finish/reopen, or increments busy on rejection.
test("an invocation ID survives completion, resync and database reopen", async () => {
  await using f = await setup();
  const granted = await lease(f.service, f);
  await ready(f.service, granted);
  expect((await run(f.service, granted)).sshExit).toBe(7);
  await ready(f.service, granted);
  refused(await run(f.service, granted, "once", "run"), "reject");
  expect(f.controls.received).toHaveLength(1);
  using db = new Database(f.path);
  expect(status(db, granted.leaseId)).toMatchObject({ busy: 0 });
  // Keep the original process open to model a restart without shutdown bookkeeping.
  const reopened = new LeaseStore(f.path, () => f.base.state.now);
  try {
    await reopened.recoverWorkspaces(() => f.deps.resolveBackend(granted.flavour, granted.class));
    expect(reopened.loadWorkspace(granted.leaseId).ready).toBe(true);
    expect(
      reopened.activity.admit({
        id: granted.leaseId,
        client: "client",
        execId: "once",
        requiresReady: true,
        idleNeutral: false,
        check: () => undefined,
        conflict: () => false,
      }),
    ).toEqual({ ok: false, code: "replay", transitions: [] });
    expect(status(db, granted.leaseId)).toMatchObject({ busy: 0 });
  } finally {
    reopened.close();
  }
});

// Kills: blocking discovery on exclusive operations, updating idle time for hello/probe, or running concurrent exclusive work.
test("exclusive exec blocks sync while discovery remains nonexclusive and idle neutral", async () => {
  await using f = await setup();
  f.controls.dependencies = new FakeDependencyPreparer();
  const granted = await lease(f.service, f);
  await ready(f.service, granted);
  const hold = Promise.withResolvers<undefined>();
  f.controls.spawnHold = hold;
  const live = run(f.service, granted);
  await f.controls.spawned.promise;
  try {
    f.base.state.now += 10;
    refused(await exchange(f.service, granted, "sync-plan", { manifest: [] }), "unavailable");
    const hello = await exchange(f.service, granted, "hello");
    expect(hello).toMatchObject({ sshExit: 0, stderr: "" });
    expect(hello.stdout.toString()).toContain("prepare");
    expect((await exchange(f.service, granted, "probe", { bun: "1.4.3" })).sshExit).toBe(0);
    using db = new Database(f.path);
    expect(status(db, granted.leaseId)).toMatchObject({ lastActivityS: 100, busy: 1 });
    expect(db.query("SELECT ready FROM workspaces").all()).toEqual([{ ready: 0 }]);
  } finally {
    hold.resolve(undefined);
    await live;
  }
  expect((await live).sshExit).toBe(7);
});

// Kills: forwarding a child trailer after termination, omitting whole-unit cleanup or losing the terminal state reason.
test.each(["preempt", "release", "expire"] as const)(
  "%s during exec takes precedence over the child",
  async (kind) => {
    await using f = await setup();
    const granted = await lease(f.service, f);
    await ready(f.service, granted);
    const hold = Promise.withResolvers<undefined>();
    f.controls.spawnHold = hold;
    const live = run(f.service, granted);
    await f.controls.spawned.promise;
    try {
      if (kind === "release") {
        await f.service.control.release(f.base.auth({ leaseId: granted.leaseId }));
      } else if (kind === "preempt") {
        expect(data(await f.service.control.preempt(granted.leaseId))).toEqual({
          preempted: true,
          state: "preempted",
        });
      } else {
        f.base.state.now = granted.expiresAt;
        await f.service.control.sweep();
      }
      refused(await live, kind === "preempt" ? "preempted" : "lease_invalid");
      expect(f.controls.stops).toEqual([granted.leaseId]);
      expect(f.controls.cleanups).toEqual([granted.leaseId]);
    } finally {
      hold.resolve(undefined);
      await live;
    }
  },
);

// Kills: collecting cross-client or leased workspaces, omitting the live maintenance check, or counting unremoved trees.
test("data plane garbage collection requires maintenance and stays within the caller scope", async () => {
  await using f = await setup();
  const other = await lease(f.service, f, { ...acquireInput, client: "other" });
  await f.service.control.release(f.base.auth({ leaseId: other.leaseId }, { client: "other" }));
  const retained = await lease(f.service, f);
  await f.service.control.release(f.base.auth({ leaseId: retained.leaseId }));
  const live = await lease(f.service, f);
  refused(await exchange(f.service, live, "gc"), "reject");
  expect(f.controls.removals).toEqual([]);
  f.maintenance.add("client");
  const gc = await exchange(f.service, live, "gc");
  expect(gc).toMatchObject({ sshExit: 0, stderr: "" });
  expect(gc.stdout.toString()).toBe('{"removed":1,"bytes":4096,"inodes":2}\n');
  expect(f.controls.removals).toEqual([retained.leaseId]);
  expect(f.controls.workspaces).toEqual(new Set([other.leaseId, live.leaseId]));
});

// Kills: exposing frontends before marker recovery resolves, treating recovered readiness as a recovered runtime, or advertising prepare without one.
test("service startup waits for recovery, then refuses workspace operations without a runtime", async () => {
  await using f = await setup();
  const granted = await lease(f.service, f);
  await ready(f.service, granted);
  const marker = Promise.withResolvers<boolean>();
  const called = Promise.withResolvers<string>();
  f.controls.marker = (id): Promise<boolean> => {
    called.resolve(id);
    return marker.promise;
  };
  f.deps.liveLeaseIds = (): ReadonlySet<string> => new Set([granted.leaseId]);
  let published = false;
  const pending = createNodeService(f.deps).then((service): NodeService => {
    published = true;
    return service;
  });
  try {
    expect(await Promise.race([called.promise, pending])).toBe(granted.leaseId);
    await Bun.sleep(0);
    expect(published).toBe(false);
  } finally {
    marker.resolve(false);
  }
  const reopened = await pending;
  try {
    const hello = await exchange(reopened, granted, "hello");
    expect(hello.sshExit).toBe(0);
    expect(HelloResponseSchema.parse(JSON.parse(hello.stdout.toString())).verbs).not.toContain(
      "prepare",
    );
    refused(await exchange(reopened, granted, "probe"), "unavailable");
    refused(await exchange(reopened, granted, "sync-plan", { manifest: [] }), "unavailable");
    refused(await run(reopened, granted), "unavailable");
  } finally {
    await reopened.close();
  }
});

// Kills: advertising or admitting a kind without a workspace provisioning path.
test("terminal is not offered or granted by the sync-only service", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const terminal = { ...selectedClass, kind: "terminal", id: "terminal" } as const;
  f.deps.admission.catalogue = (): AdmissionCatalogue => ({
    ...catalogue(),
    classes: [selectedClass, terminal],
  });
  const service = await createNodeService(f.deps);
  try {
    expect(data(await service.control.offer(f.base.auth({}))).kinds).toEqual(["check"]);
    expect(
      data(
        await service.control.acquire(
          f.base.auth({
            ...acquireInput,
            kind: "terminal",
            class: "terminal",
          }),
        ),
      ),
    ).toMatchObject({ ok: false, reason: "KindNotOffered" });
    expect(data(await service.control.list(f.base.auth({})))).toEqual([]);
    expect(f.controls.roots).toEqual([]);
  } finally {
    await service.close();
  }
});

// Kills: keeping a grant after failed exclusive mkdir, starting on a pre-existing tree or later deleting it via GC.
test("failed workspace creation rolls back the grant without acquiring ownership", async () => {
  await using f = await setup();
  f.controls.failMkdir = true;
  expect(await f.service.control.acquire(f.base.auth(acquireInput))).toEqual(internal);
  const [failed] = data(await f.service.control.list(f.base.auth({})));
  if (failed === undefined) throw new Error("missing failed grant");
  expect(failed.state).toBe("released");
  expect(f.controls.roots).toEqual([]);
  f.controls.failMkdir = false;
  const live = await lease(f.service, f);
  f.maintenance.add("client");
  expect((await exchange(f.service, live, "gc")).stdout.toString()).toBe(
    '{"removed":0,"bytes":0,"inodes":0}\n',
  );
  expect(f.controls.workspaces.has(failed.leaseId)).toBe(true);
});

// Kills: enabling retention without wiring its proof pass into the data-plane GC, or letting
// that proof remove the unowned tree left behind by failed provisioning.
test("retention-enabled gc proves failed provisioning artifacts without touching its tree", async () => {
  using file = temporaryDatabase();
  const f = configure(file.path);
  const service = await createNodeService({ ...f.deps, leaseRetentionDays: 1 });
  try {
    f.controls.failMkdir = true;
    expect(await service.control.acquire(f.base.auth(acquireInput))).toEqual(internal);
    const [failed] = data(await service.control.list(f.base.auth({})));
    if (failed === undefined) throw new Error("missing failed grant");
    f.controls.failMkdir = false;
    const live = await lease(service, f);
    f.maintenance.add("client");
    expect((await exchange(service, live, "gc")).stdout.toString()).toBe(
      '{"removed":0,"bytes":0,"inodes":0}\n',
    );
    expect(f.controls.sweeps).toEqual([failed.leaseId]);
    expect(f.controls.removals).toEqual([]);
    expect(f.controls.workspaces.has(failed.leaseId)).toBe(true);
    using db = new Database(file.path);
    expect(db.query("SELECT leaseId FROM workspace_reclaim_proof").all()).toEqual([
      { leaseId: failed.leaseId },
    ]);
  } finally {
    await service.close();
  }
});

// Kills: marking an unproven cleanup as clean on release or a later sweep, even after an earlier stop
// failure, or a sweep that does not try the removal again.
test("cleanup stays pending after runtime retirement and repeated sweeps", async () => {
  await using f = await setup();
  const granted = await lease(f.service, f);
  await ready(f.service, granted);
  f.controls.failStop = true;
  refused(await run(f.service, granted), "unavailable");
  f.controls.failCleanup = true;
  await f.service.control.release(f.base.auth({ leaseId: granted.leaseId }));
  using db = new Database(f.path);
  expect(status(db, granted.leaseId)).toMatchObject({ state: "released", cleanupPending: 1 });
  await f.service.control.sweep();
  expect(status(db, granted.leaseId)).toMatchObject({ cleanupPending: 1 });
  expect(db.query("SELECT reason FROM retired").all()).toEqual([
    { reason: "Execution stop could not be proven" },
  ]);
  expect(f.controls.cleanups).toEqual([granted.leaseId, granted.leaseId]);
});

// Kills: trusting runtime readiness alone, claiming IDs on refusal, or committing the ID before the busy update.
test("authoritative readiness and replay acquisition share the activity transaction", async () => {
  await using f = await setup();
  const granted = await lease(f.service, f);
  await ready(f.service, granted);
  using db = new Database(f.path);
  db.run("UPDATE workspaces SET ready = 0 WHERE leaseId = ?", [granted.leaseId]);
  refused(await run(f.service, granted), "unavailable");
  expect(db.query("SELECT * FROM exec_ids").all()).toEqual([]);
  db.run("UPDATE workspaces SET ready = 1 WHERE leaseId = ?", [granted.leaseId]);
  db.run(`CREATE TRIGGER fail_busy BEFORE UPDATE OF busy ON leases WHEN NEW.busy > OLD.busy
    BEGIN SELECT RAISE(ABORT, 'test activity failure'); END`);
  refused(await run(f.service, granted), "unavailable");
  expect(db.query("SELECT * FROM exec_ids").all()).toEqual([]);
  expect(status(db, granted.leaseId)).toMatchObject({ busy: 0 });
  db.run("DROP TRIGGER fail_busy");
  expect((await run(f.service, granted)).sshExit).toBe(7);
});

// Kills: closing the database before live activity finishes, or cleaning a live runtime twice.
test("service shutdown joins teardown and closes idempotently", async () => {
  await using f = await setup();
  const granted = await lease(f.service, f);
  await ready(f.service, granted);
  const hold = Promise.withResolvers<undefined>();
  f.controls.spawnHold = hold;
  const live = run(f.service, granted);
  await f.controls.spawned.promise;
  try {
    const closing = f.service.close();
    expect(f.service.close()).toBe(closing);
    await closing;
    refused(await live, "lease_invalid");
    expect(f.controls.cleanups).toEqual([granted.leaseId]);
    refused(await exchange(f.service, granted, "hello"), "lease_invalid");
    using db = new Database(f.path);
    expect(status(db, granted.leaseId)).toMatchObject({ busy: 0 });
  } finally {
    hold.resolve(undefined);
    await live;
  }
});

function singleFileArchive(): Uint8Array {
  const archive = new Uint8Array(2048);
  const encode = new TextEncoder();
  archive.set(encode.encode("source"), 0);
  archive.set(encode.encode("0000644\0"), 100);
  archive.set(encode.encode("00000000001\0"), 124);
  archive.set(encode.encode("00000000000\0"), 136);
  archive.fill(32, 148, 156);
  archive.set(encode.encode("0"), 156);
  archive.set(encode.encode("ustar\0" + "00"), 257);
  const checksum = archive.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
  archive.set(encode.encode(checksum.toString(8).padStart(6, "0") + "\0 "), 148);
  archive[512] = 65;
  return archive;
}

// Kills: dropping parsed archive entries when calling runtime.syncApply or publishing a different manifest.
test("sync-apply sends the actual planned file to the backend and persists the manifest", async () => {
  await using f = await setup();
  const granted = await lease(f.service, f);
  const manifest = [
    {
      path: "source",
      type: "file",
      size: 1,
      mtime: 0,
      mode: 0o644,
      sha256: createHash("sha256").update("A").digest("hex"),
    },
  ];
  const planned = await exchange(f.service, granted, "sync-plan", { manifest });
  expect(planned.sshExit).toBe(0);
  const { planId, need, remove } = SyncPlanResponseSchema.parse(
    JSON.parse(planned.stdout.toString()),
  );
  expect({ need, remove }).toEqual({ need: ["source"], remove: [] });
  const body = singleFileArchive();
  const applied = await exchange(
    f.service,
    granted,
    "sync-apply",
    { planId, bytes: body.length },
    body,
  );
  expect(applied).toMatchObject({ sshExit: 0, stderr: "" });
  expect(applied.stdout.toString()).toBe('{"applied":1,"bytes":2048}\n');
  expect(f.controls.installed).toMatchObject([{ path: "source", data: Uint8Array.of(65) }]);
  using db = new Database(f.path);
  const snapshot = db
    .query<{ manifest: string; ready: number }, [string]>(
      "SELECT manifest, ready FROM workspaces WHERE leaseId = ?",
    )
    .get(granted.leaseId);
  expect(snapshot?.ready).toBe(1);
  expect(JSON.parse(snapshot?.manifest ?? "null")).toEqual(manifest);
});

// Kills: terminating only the runtime and not aborting an admitted, nonexclusive GC activity.
test("release aborts live GC before it can delete a tree", async () => {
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
  try {
    expect(await Promise.race([measured.promise, gc])).toBe(old.leaseId);
    await f.service.control.release(f.base.auth({ leaseId: caller.leaseId }));
  } finally {
    allowMeasurement.resolve(undefined);
  }
  refused(await gc, "lease_invalid");
  expect(f.controls.removals).toEqual([]);
});
