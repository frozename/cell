import type { ManifestEntry } from "@cell/contract";

import {
  calculatePlan,
  type IsolationBackend,
  type LeaseState,
  type WorkspaceApplier,
  WorkspaceSync,
} from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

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

function openLease(path: string, now = clock, input = grant): LeaseStore {
  const store = new LeaseStore(path, now);
  expect(store.acquire(input, limits).granted).toBe(true);
  return store;
}

function stage(
  store: LeaseStore,
  entries: readonly ManifestEntry[],
  signal = new AbortController().signal,
): Promise<{ commit(): boolean }> {
  return createWorkspacePublisher(store)(entries, grant.id, active, signal);
}

async function publish(store: LeaseStore): Promise<void> {
  expect((await stage(store, manifest)).commit()).toBe(true);
}

async function expectUnrecoverable(
  path: string,
  reason: string,
  resolveBackend: Parameters<LeaseStore["recoverWorkspaces"]>[0] = cleanBackend,
): Promise<void> {
  const recovered = new LeaseStore(path, clock, () => new Set([grant.id]));
  expect(await recovered.recoverWorkspaces(resolveBackend)).toEqual(new Map());
  expect(recovered.loadWorkspace(grant.id).ready).toBe(false);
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
  const store = openLease(database.path);
  store.markWorkspaceUnready(grant.id);
  await stage(store, manifest);
  using read = new Database(database.path);
  expect(read.query("SELECT manifest, ready, generation FROM workspaces").get()).toEqual({
    manifest: "[]",
    ready: 0,
    generation: 0,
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
  const store = openLease(database.path);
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
  const store = openLease(database.path);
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
  const store = openLease(database.path);
  if (mode !== "missing") await publish(store);
  store.close();
  using write = new Database(database.path);
  write.run("PRAGMA ignore_check_constraints = ON");
  if (sql !== "") write.run(sql);
  const reopened = new LeaseStore(database.path, clock);
  expect(reopened.loadWorkspace(grant.id)).toEqual({ manifest: [], ready: false });
  reopened.close();
  await expectUnrecoverable(database.path, reason);
});

// Kills: losing a clean manifest on reopen, restoring it as unready, or restoring an empty snapshot.
test("a clean workspace restores readiness and identical need/remove after restart", async () => {
  using database = temporaryDatabase();
  const store = openLease(database.path);
  await publish(store);
  const before = calculatePlan(manifest, desired, "before-restart");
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
  const { need, remove, planId } = calculatePlan(restored.manifest, desired, "after-restart");
  expect({ need, remove }).toEqual({ need: before.need, remove: before.remove });
  expect(planId).not.toBe(before.planId);
  expect(sync.plan(grant.id, active, desired)).toEqual({
    ...calculatePlan(restored.manifest, desired, "after-restart"),
    need: before.need,
    remove: before.remove,
  });
  expect(reopened.list(grant.client).leases[0]?.state).toBe("active");
  reopened.close();
});

// Kills: treating a terminated lease as restorable based on the pre-probe active lease snapshot.
test("a marker result does not restore a lease released during discovery", async () => {
  using database = temporaryDatabase();
  const store = openLease(database.path);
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
  const store = openLease(database.path);
  await publish(store);
  store.markWorkspaceUnready(grant.id);
  expect(store.loadWorkspace(grant.id).ready).toBe(false);
  expect((await stage(store, desired)).commit()).toBe(true);
  using read = new Database(database.path);
  expect(read.query("SELECT ready, generation FROM workspaces").get()).toEqual({
    ready: 1,
    generation: 2,
  });
  expect(store.loadWorkspace(grant.id)).toEqual({ ready: true, manifest: desired });
  store.close();
});

// Kills: committing a staged workspace after release, absolute/idle expiry, preemption or signal abort.
test.each(["released", "expired", "idle", "preempted", "aborted"])(
  "manifest commit does not write when %s",
  async (mode) => {
    using database = temporaryDatabase();
    const controller = new AbortController();
    let now = clock();
    const store = openLease(database.path, () => now, {
      ...grant,
      idleTtlS: mode === "idle" ? 2 : null,
    });
    await publish(store);
    using read = new Database(database.path);
    const row = read.query("SELECT * FROM workspaces");
    const before = row.get();
    const pending = await stage(store, desired, controller.signal);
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
    expect(pending.commit()).toBe(false);
    expect(row.get()).toEqual(before);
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
    const store = openLease(database.path);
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
      (id: string) => {
        store.markWorkspaceUnready(id);
      },
    );
    const plan = sync.plan(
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
  const store = openLease(database.path);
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
      store.markWorkspaceUnready(id);
    },
  );
  const plan = sync.plan(grant.id, active, desired);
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
