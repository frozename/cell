import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveReader,
  calculatePlan,
  type IsolationBackend,
  type IsolationUnit,
  type LeaseState,
  parseManifest,
  SyncLeaseInvalid,
  SyncReject,
  WorkPacer,
  type WorkspaceApplier,
  WorkspaceSync,
} from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";

import { LeaseStore } from "../src/lease-store.js";
import { createWorkspacePublisher } from "../src/workspace-state.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";

const manifest: ManifestEntry[] = [
  { path: "keep", type: "directory", size: 0, mtime: 0, mode: 0o755 },
  { path: "old", type: "directory", size: 0, mtime: 0, mode: 0o755 },
];
const desired: ManifestEntry[] = [
  { path: "keep", type: "directory", size: 0, mtime: 0, mode: 0o755 },
  { path: "new", type: "directory", size: 0, mtime: 0, mode: 0o755 },
];
const active = (): LeaseState => ({ state: "active", expiresAt: 110_000 });
const cleanBackend = (): Pick<IsolationBackend, "hasUnfinishedWorkspacePublish"> => ({});

async function openLease(path: string, now = clock, input = grant): Promise<LeaseStore> {
  const store = new LeaseStore(path, now);
  await store.recoverWorkspaces(cleanBackend);
  expect(store.acquire(input, limits).granted).toBe(true);
  return store;
}

function stage(
  store: LeaseStore,
  entries: readonly ManifestEntry[],
  signal = new AbortController().signal,
  fence?: number,
): Promise<{ commit(): boolean }> {
  return createWorkspacePublisher(store)(entries, grant.id, active, signal, fence);
}

async function publish(store: LeaseStore): Promise<void> {
  const fence = store.markWorkspaceUnready(grant.id);
  expect((await stage(store, manifest, undefined, fence)).commit()).toBe(true);
}

function expectPublished(store: LeaseStore, path: string, entries: readonly ManifestEntry[]): void {
  expect(store.isWorkspaceReady(grant.id)).toBe(true);
  using read = new Database(path);
  const row = read
    .query<{ manifest: string }, [string]>("SELECT manifest FROM workspaces WHERE leaseId = ?")
    .get(grant.id);
  expect(JSON.parse(row?.manifest ?? "null")).toEqual(entries);
}

async function expectUnrecoverable(
  path: string,
  reason: string,
  resolveBackend: Parameters<LeaseStore["recoverWorkspaces"]>[0] = cleanBackend,
): Promise<void> {
  const recovered = new LeaseStore(path, clock, () => new Set([grant.id]));
  expect(await recovered.recoverWorkspaces(resolveBackend)).toEqual(new Map());
  expect(recovered.isWorkspaceReady(grant.id)).toBe(false);
  recovered.close();
  const reopened = new LeaseStore(path, clock);
  expect(reopened.list(grant.client).leases).toMatchObject([
    { id: grant.id, state: "expired", reason, cleanupPending: true },
  ]);
  expect(
    reopened.readEvents(grant.client, 0, 10).map(({ kind, reason }) => [kind, reason]),
  ).toEqual([
    ["acquire", null],
    ["expire", reason],
  ]);
  expect(await reopened.recoverWorkspaces(cleanBackend)).toEqual(new Map());
  reopened.close();
}

// Kills: restoring or publishing the staged manifest after a crash before commit.
test("crash between stage and commit with a pending publish never restores readiness", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  const fence = store.markWorkspaceUnready(grant.id);
  await stage(store, manifest, undefined, fence);
  using read = new Database(database.path);
  expect(read.query("SELECT manifest, ready, generation FROM workspaces").get()).toEqual({
    manifest: "[]",
    ready: 0,
    generation: 1,
  });
  store.close();
  await expectUnrecoverable(database.path, "workspace_publish_pending", () => ({
    hasUnfinishedWorkspacePublish: (): Promise<boolean> => Promise.resolve(true),
  }));
});

// Kills: skipping the backend marker check for ready rows or assuming a failed marker probe is clear.
test.each([
  ["pending", "workspace_publish_pending"],
  ["throws", "workspace_marker_check_failed"],
])("recovery distrusts a ready row when marker probe %s", async (mode, reason) => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  store.close();
  const requests: string[] = [];
  await expectUnrecoverable(database.path, reason, () => ({
    hasUnfinishedWorkspacePublish: (id): Promise<boolean> => {
      requests.push(id);
      return mode === "pending"
        ? Promise.resolve(true)
        : Promise.reject(new Error("marker unavailable"));
    },
  }));
  expect(requests).toEqual([grant.id]);
});

// Kills: treating an unavailable backend as a known backend with no marker support.
test("a ready row cannot restore a lease whose backend cannot be resolved", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  store.close();
  await expectUnrecoverable(database.path, "workspace_unrecoverable", () => undefined);
});

// Kills: authorizing missing, invalidated or torn rows, or parsing JSON without validating the full manifest.
test.each([
  ["missing", "workspace_row_missing", ""],
  ["unready", "workspace_unready", "UPDATE workspaces SET ready = 0"],
  ["truncated JSON", "workspace_row_corrupt", "UPDATE workspaces SET manifest = '['"],
  [
    "invalid manifest",
    "workspace_row_corrupt",
    "UPDATE workspaces SET manifest = json_array(json_extract(manifest, '$[0]'), json_extract(manifest, '$[0]'))",
  ],
  ["invalid ready flag", "workspace_row_corrupt", "UPDATE workspaces SET ready = 2"],
  ["invalid generation", "workspace_row_corrupt", "UPDATE workspaces SET generation = 0"],
  [
    "unready with torn JSON",
    "workspace_row_corrupt",
    "UPDATE workspaces SET ready = 0, manifest = '['",
  ],
])("recovery ends leases with %s workspace state", async (mode, reason, sql) => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  if (mode !== "missing") await publish(store);
  store.close();
  using write = new Database(database.path);
  write.run("PRAGMA ignore_check_constraints = ON");
  if (sql !== "") write.run(sql);
  const reopened = new LeaseStore(database.path, clock);
  expect(reopened.isWorkspaceReady(grant.id)).toBe(false);
  reopened.close();
  await expectUnrecoverable(database.path, reason);
});

// Kills: losing a clean manifest on reopen, restoring it as unready, or restoring an empty snapshot.
test("a clean workspace restores readiness and identical need/remove after restart", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  const before = await calculatePlan(
    manifest,
    desired,
    "before-restart",
    new WorkPacer(() => undefined),
  );
  expect(before).toMatchObject({ need: ["new"], remove: ["old"] });
  store.close();
  const reopened = new LeaseStore(database.path, clock);
  const recovered = await reopened.recoverWorkspaces(() => ({
    hasUnfinishedWorkspacePublish: (): Promise<boolean> => Promise.resolve(false),
  }));
  const restored = recovered.get(grant.id);
  expect(restored).toEqual({ manifest, ready: true });
  if (restored === undefined) throw new Error("Missing restored workspace");
  const applier = {
    removeEntries: (): Promise<void> => Promise.resolve(),
    installEntries: (): Promise<void> => Promise.resolve(),
  };
  const sync = WorkspaceSync.restore(restored, {
    now: () => 100_000,
    nextId: () => "after-restart",
    applier,
    publish: createWorkspacePublisher(reopened),
  });
  expect(sync.isReady()).toBe(true);
  const { need, remove, planId } = await calculatePlan(
    restored.manifest,
    desired,
    "after-restart",
    new WorkPacer(() => undefined),
  );
  expect({ need, remove }).toEqual({ need: before.need, remove: before.remove });
  expect(planId).not.toBe(before.planId);
  expect(await sync.plan(grant.id, active, desired)).toEqual({
    ...(await calculatePlan(
      restored.manifest,
      desired,
      "after-restart",
      new WorkPacer(() => undefined),
    )),
    need: before.need,
    remove: before.remove,
  });
  expect(reopened.list(grant.client).leases[0]?.state).toBe("active");
  reopened.close();
});

// Kills: treating a terminated lease as restorable based on the pre-probe active lease snapshot.
test("a marker result does not restore a lease released during discovery", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  const recovered = new LeaseStore(database.path, clock);
  expect(
    await recovered.recoverWorkspaces(() => ({
      hasUnfinishedWorkspacePublish: (id): Promise<boolean> => {
        expect(store.release(id, grant.client).changed).toBe(true);
        return Promise.resolve(false);
      },
    })),
  ).toEqual(new Map());
  expect(recovered.list(grant.client).leases).toMatchObject([
    { state: "released", reason: null, cleanupPending: true },
  ]);
  recovered.close();
  store.close();
});

// Kills: publishing only on insert or changing readiness without updating the manifest and generation.
test("publishing after invalidation advances the persisted manifest generation", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  const fence = store.markWorkspaceUnready(grant.id);
  expect(store.isWorkspaceReady(grant.id)).toBe(false);
  expect((await stage(store, desired, undefined, fence)).commit()).toBe(true);
  using read = new Database(database.path);
  expect(read.query("SELECT ready, generation FROM workspaces").get()).toEqual({
    ready: 1,
    generation: 2,
  });
  expectPublished(store, database.path, desired);
  store.close();
});

// Kills: committing a staged workspace after release, absolute/idle expiry, preemption or signal abort.
test.each(["released", "expired", "idle", "preempted", "aborted"])(
  "manifest commit does not write when %s",
  async (mode) => {
    using database = temporaryDatabase();
    const controller = new AbortController();
    let now = clock();
    const store = await openLease(database.path, () => now, {
      ...grant,
      idleTtlS: mode === "idle" ? 2 : null,
    });
    await publish(store);
    const fence = store.markWorkspaceUnready(grant.id);
    using read = new Database(database.path);
    const row = read.query("SELECT * FROM workspaces");
    const before = row.get();
    const pending = await stage(store, desired, controller.signal, fence);
    expect(row.get()).toEqual(before);
    switch (mode) {
      case "released":
        expect(store.release(grant.id, grant.client).changed).toBe(true);
        break;
      case "expired":
        now = 110;
        break;
      case "idle":
        now = 102;
        break;
      case "preempted":
        expect(store.preempt(grant.id).changed).toBe(true);
        break;
      case "aborted":
        controller.abort();
        break;
    }
    const lease = read.query("SELECT * FROM leases");
    const beforeCommit = lease.get();
    const workspaceBeforeCommit = row.get();
    expect(pending.commit()).toBe(false);
    expect(row.get()).toEqual(workspaceBeforeCommit);
    expect(lease.get()).toEqual(beforeCommit);
    store.close();
  },
);

function crashApplier(path: string, mode: string, crash: Error): WorkspaceApplier {
  const firstMutation = (): Promise<void> => {
    using reopened = new Database(path);
    expect(reopened.query("SELECT ready FROM workspaces WHERE leaseId = ?").get(grant.id)).toEqual({
      ready: 0,
    });
    return Promise.reject(crash);
  };
  return {
    removeEntries:
      mode === "incremental"
        ? firstMutation
        : (): Promise<void> => Promise.reject(new Error("not incremental")),
    installEntries: () => Promise.reject(new Error("install after failure")),
    ...(mode === "batch" ? { applyBatch: firstMutation } : {}),
  };
}

// Kills: moving durable invalidation after an applier call or omitting it on either apply path.
test.each(["batch", "incremental"])(
  "reopened DB is unready before the %s applier",
  async (mode) => {
    using database = temporaryDatabase();
    const store = await openLease(database.path);
    await publish(store);
    const crash = new Error("simulated crash before publication");
    const sync = new WorkspaceSync(
      () => 100_000,
      () => "remove-only",
      crashApplier(database.path, mode, crash),
      createWorkspacePublisher(store),
      manifest,
      true,
      undefined,
      (id) => store.markWorkspaceUnready(id),
    );
    const plan = await sync.plan(
      grant.id,
      active,
      manifest.filter(({ path }) => path === "keep"),
    );
    const error: unknown = await sync
      .apply(grant.id, active, new AbortController().signal, plan.planId, 0, {
        read: () => Promise.resolve({ bytes: 0, entries: [] }),
      })
      .catch((failure: unknown) => failure);
    expect(error).toBe(crash);
    expect(sync.isReady()).toBe(false);
    store.close();
    await expectUnrecoverable(database.path, "workspace_unready");
  },
);

// Kills: leaving a ready row visible during removeEntries or installEntries, or invalidating more than once per apply.
test("incremental remove and install both see durable invalidation in a reopened DB", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  const calls: string[] = [];
  const observe = (operation: string): void => {
    calls.push(operation);
    using reopened = new Database(database.path);
    expect(reopened.query("SELECT ready FROM workspaces WHERE leaseId = ?").get(grant.id)).toEqual({
      ready: 0,
    });
  };
  const crash = new Error("simulated crash during install");
  const sync = new WorkspaceSync(
    () => 100_000,
    () => "update",
    {
      removeEntries: (paths): Promise<void> => {
        expect(paths).toEqual(["old"]);
        observe("remove");
        return Promise.resolve();
      },
      installEntries: (entries): Promise<void> => {
        expect(entries.map(({ path }) => path)).toEqual(["new"]);
        observe("install");
        return Promise.reject(crash);
      },
    },
    createWorkspacePublisher(store),
    manifest,
    true,
    undefined,
    (id) => {
      calls.push("invalidate");
      expect(id).toBe(grant.id);
      return store.markWorkspaceUnready(id);
    },
  );
  const plan = await sync.plan(grant.id, active, desired);
  const error: unknown = await sync
    .apply(grant.id, active, new AbortController().signal, plan.planId, 0, {
      read: () =>
        Promise.resolve({
          bytes: 0,
          entries: [
            {
              path: "new",
              type: "directory",
              size: 0,
              mtime: "0",
              mode: 0o755,
              data: new Uint8Array(),
              sparse: false,
            },
          ],
        }),
    })
    .catch((failure: unknown) => failure);
  expect(error).toBe(crash);
  expect(calls).toEqual(["invalidate", "remove", "install"]);
  expect(sync.isReady()).toBe(false);
  store.close();
  await expectUnrecoverable(database.path, "workspace_unready");
});

function managedSync(store: LeaseStore, applier: WorkspaceApplier): WorkspaceSync {
  return WorkspaceSync.restore(
    { manifest, ready: true },
    {
      now: () => 100_000,
      nextId: () => "managed",
      applier,
      publish: createWorkspacePublisher(store),
    },
  );
}

function observingApplier(calls: string[]): WorkspaceApplier {
  return {
    removeEntries: (): Promise<void> => {
      calls.push("remove");
      return Promise.resolve();
    },
    installEntries: (): Promise<void> => {
      calls.push("install");
      return Promise.resolve();
    },
  };
}

const emptyArchive: ArchiveReader = { read: () => Promise.resolve({ bytes: 0, entries: [] }) };

// Kills: limiting explicit invalidation to the executor cache, allowing recovery to reuse a stale manifest.
test("invalidation persists across restart and cannot restore the previous manifest", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  const sync = managedSync(store, observingApplier([]));
  expect(sync.isReady()).toBe(true);
  sync.invalidate(grant.id);
  expect(store.isWorkspaceReady(grant.id)).toBe(false);
  expect(sync.isReady()).toBe(false);
  expect(
    await sync.plan(grant.id, active, desired).catch((error: unknown) => error),
  ).toBeInstanceOf(SyncReject);
  store.close();
  await expectUnrecoverable(database.path, "workspace_unready");
});

// Kills: validating or copying a manifest again that its request has already validated, or taking
// one that nobody validated as it is.
test("the publisher commits a validated manifest as it is and validates any other", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  const committed: unknown[] = [];
  const observed = spyOn(store, "commitWorkspace").mockImplementation((_id, entries) => {
    committed.push(entries);
    return true;
  });
  try {
    const pacer = new WorkPacer(() => undefined);
    const validated = await parseManifest(structuredClone(manifest), pacer);
    if (validated === undefined) throw new Error("invalid manifest");
    expect((await stage(store, validated)).commit()).toBe(true);
    expect((await stage(store, manifest)).commit()).toBe(true);
    expect(committed).toEqual([manifest, manifest]);
    expect(committed[0]).toBe(validated);
    expect(committed[1]).not.toBe(manifest);
    const outside: ManifestEntry = {
      path: "../out",
      type: "directory",
      size: 0,
      mtime: 0,
      mode: 0,
    };
    expect(await stage(store, [outside]).catch((error: unknown) => error)).toBeInstanceOf(
      SyncReject,
    );
  } finally {
    observed.mockRestore();
    store.close();
  }
});

// Kills: inserting a ready row or accepting a publication without a fence from durable invalidation.
test("commit without a durable mark or without its fence writes nothing", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  using read = new Database(database.path);
  const workspace = read.query("SELECT * FROM workspaces");
  const signal = new AbortController().signal;
  expect(store.commitWorkspace(grant.id, manifest, signal, 1)).toBe(false);
  expect(workspace.all()).toEqual([]);
  store.markWorkspaceUnready(grant.id);
  const before = workspace.all();
  expect((await stage(store, manifest)).commit()).toBe(false);
  expect(workspace.all()).toEqual(before);
  store.close();
});

// Kills: accepting an older mark's fence or reusing a fence after a successful publication.
test("only the current unready generation can publish, once", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  const signal = new AbortController().signal;
  const older = store.markWorkspaceUnready(grant.id);
  const pending = await createWorkspacePublisher(store)(manifest, grant.id, active, signal, older);
  const current = store.markWorkspaceUnready(grant.id);
  using read = new Database(database.path);
  const workspace = read.query("SELECT * FROM workspaces");
  const before = workspace.all();
  expect(pending.commit()).toBe(false);
  expect(workspace.all()).toEqual(before);
  const publishCurrent = await createWorkspacePublisher(store)(
    desired,
    grant.id,
    active,
    signal,
    current,
  );
  expect(publishCurrent.commit()).toBe(true);
  expectPublished(store, database.path, desired);
  expect(publishCurrent.commit()).toBe(false);
  store.close();
});

// Kills: unlocking workspace operations at construction or before asynchronous recovery completes.
test("workspace reads and writes refuse before and during recovery", async () => {
  using database = temporaryDatabase();
  const writer = await openLease(database.path);
  await publish(writer);
  const second = { ...grant, id: "second", slot: "second" };
  expect(writer.acquire(second, limits).granted).toBe(true);
  const fence = writer.markWorkspaceUnready(second.id);
  writer.close();
  const store = new LeaseStore(database.path, clock);
  using read = new Database(database.path);
  const rows = read.query("SELECT * FROM workspaces ORDER BY leaseId");
  const before = rows.all();
  const checkGate = (): void => {
    expect(store.isWorkspaceReady(grant.id)).toBe(false);
    expect(() => store.markWorkspaceUnready(grant.id)).toThrow(SyncLeaseInvalid);
    expect(store.commitWorkspace(second.id, desired, new AbortController().signal, fence)).toBe(
      false,
    );
    expect(rows.all()).toEqual(before);
  };
  checkGate();
  const probe = Promise.withResolvers<boolean>();
  const recovery = store.recoverWorkspaces(() => ({
    hasUnfinishedWorkspacePublish: (): Promise<boolean> => probe.promise,
  }));
  checkGate();
  probe.resolve(false);
  expect(await recovery).toEqual(new Map([[grant.id, { manifest, ready: true }]]));
  expectPublished(store, database.path, manifest);
  store.close();
});

// Kills: permitting restorable readiness without a marker check for a backend that provides batch apply.
test("a lease backend with batch apply and no marker reader cannot recover", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  store.close();
  let creates = 0;
  const backend: Pick<IsolationBackend, "createLease"> = {
    createLease: (): Promise<IsolationUnit> => {
      creates += 1;
      return Promise.resolve({
        workspaceApplier: {
          ...observingApplier([]),
          applyBatch: () => Promise.resolve(),
        },
        spawn: () => Promise.reject(new Error("unexpected spawn")),
        kill: () => Promise.resolve(),
        cleanup: () => Promise.resolve(),
      });
    },
  };
  await expectUnrecoverable(database.path, "workspace_unrecoverable", () => backend);
  expect(creates).toBe(0);
});

// Kills: removing the failed-mark throw or mutating when the node's lease state rejects the mark.
test.each(["released", "expired", "idle-due", "preempted", "unknown"])(
  "markWorkspaceUnready refuses lease mode %s before calling the applier",
  async (mode) => {
    using database = temporaryDatabase();
    let now = clock();
    const store = await openLease(database.path, () => now, {
      ...grant,
      idleTtlS: mode === "idle-due" ? 2 : null,
    });
    await publish(store);
    const calls: string[] = [];
    const sync = managedSync(store, observingApplier(calls));
    const id = mode === "unknown" ? "unknown" : grant.id;
    const plan = await sync.plan(id, active, manifest);
    switch (mode) {
      case "released":
        expect(store.release(id, grant.client).changed).toBe(true);
        break;
      case "expired":
        now = 110;
        break;
      case "idle-due":
        now = 102;
        break;
      case "preempted":
        expect(store.preempt(id).changed).toBe(true);
        break;
      case "unknown":
        break;
    }
    using read = new Database(database.path);
    const workspace = read.query("SELECT * FROM workspaces ORDER BY leaseId");
    const before = workspace.all();
    expect(() => store.markWorkspaceUnready(id)).toThrow(SyncLeaseInvalid);
    expect(workspace.all()).toEqual(before);
    const error: unknown = await sync
      .apply(id, active, new AbortController().signal, plan.planId, 0, emptyArchive)
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(SyncLeaseInvalid);
    expect(calls).toEqual([]);
    expect(workspace.all()).toEqual(before);
    store.close();
  },
);

// Kills: moving the durable invalidation after validation of the apply archive against the plan.
test("missing planned entries leave the reopened workspace unready", async () => {
  using database = temporaryDatabase();
  const store = await openLease(database.path);
  await publish(store);
  const calls: string[] = [];
  const sync = managedSync(store, observingApplier(calls));
  const plan = await sync.plan(grant.id, active, desired);
  expect(plan.need).toEqual(["new"]);
  const error: unknown = await sync
    .apply(grant.id, active, new AbortController().signal, plan.planId, 0, emptyArchive)
    .catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(SyncReject);
  expect(calls).toEqual([]);
  store.close();
  using read = new Database(database.path);
  expect(read.query("SELECT ready FROM workspaces").get()).toEqual({ ready: 0 });
  await expectUnrecoverable(database.path, "workspace_unready");
});

// Kills: requiring a separately wired durable hook or dropping its fence on either publication path.
test.each(["incremental", "batch"])(
  "a managed %s apply publishes with the fence from its own mark",
  async (mode) => {
    using database = temporaryDatabase();
    const store = await openLease(database.path);
    await publish(store);
    const calls: string[] = [];
    const applier = observingApplier(calls);
    const sync = managedSync(
      store,
      mode === "incremental"
        ? applier
        : {
            ...applier,
            applyBatch: async (remove, _entries, signal, prepare): Promise<void> => {
              calls.push("batch");
              expect(remove).toEqual(["old"]);
              expect(store.isWorkspaceReady(grant.id)).toBe(false);
              const publication = await prepare(signal);
              expect(publication.admit()).toBe(true);
              await publication.commit(signal);
            },
          },
    );
    const keep = manifest.filter(({ path }) => path === "keep");
    const plan = await sync.plan(grant.id, active, keep);
    expect(
      await sync.apply(
        grant.id,
        active,
        new AbortController().signal,
        plan.planId,
        0,
        emptyArchive,
      ),
    ).toEqual({ applied: 0, bytes: 0 });
    expect(calls).toEqual(mode === "incremental" ? ["remove", "install"] : ["batch"]);
    expectPublished(store, database.path, keep);
    store.close();
  },
);
