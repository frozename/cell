import { type ManifestEntry, SyncPlanRequestSchema } from "@cell/contract";
import { JsonReader } from "@cell/contract/untrusted";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";

import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";
import { lease, ready, refused, run, setup } from "./node-service-fixture.js";

const manifest: ManifestEntry[] = [
  { path: "keep", type: "directory", size: 0, mtime: 0, mode: 0o755 },
];

type Work = {
  readonly statements: string[];
  parses(): number;
  validations(): number;
  [Symbol.dispose]: () => void;
};

/** Counts the workspace statements, manifest parses and manifest validations from here on. */
function countWork(): Work {
  const query = spyOn(Database.prototype, "query");
  // A stored text is read in one step without a limit, unlike a request header.
  const step = spyOn(JsonReader.prototype, "step");
  const { args } = SyncPlanRequestSchema.shape;
  // The schema materialises its methods on first use, and only a plain property can be spied on.
  args.safeParse({ manifest: [] });
  const validate = spyOn(args, "safeParse");
  return {
    get statements(): string[] {
      return query.mock.calls.map(([sql]) => sql).filter((sql) => /\bworkspaces\b/.test(sql));
    },
    parses: () => step.mock.calls.filter(([maxBytes]) => maxBytes === Infinity).length,
    validations: () => validate.mock.calls.length,
    [Symbol.dispose]: (): void => {
      query.mockRestore();
      step.mockRestore();
      validate.mockRestore();
    },
  };
}

async function readyStore(path: string): Promise<LeaseStore> {
  const store = new LeaseStore(path, clock);
  await store.recoverWorkspaces(() => ({}));
  expect(store.acquire(grant, limits).granted).toBe(true);
  publish(store);
  return store;
}

function publish(store: LeaseStore): void {
  const fence = store.markWorkspaceUnready(grant.id);
  expect(store.commitWorkspace(grant.id, manifest, new AbortController().signal, fence)).toBe(true);
}

function admit(store: LeaseStore, execId: string, conflict = false): string {
  const decision = store.activity.admit<string>({
    id: grant.id,
    client: grant.client,
    execId,
    requiresReady: true,
    idleNeutral: false,
    check: () => undefined,
    conflict: () => conflict,
  });
  return decision.ok ? "ok" : decision.code;
}

function recordedIds(path: string): unknown[] {
  using db = new Database(path);
  return db.query("SELECT execId FROM exec_ids ORDER BY execId").values().flat();
}

// Kills: reading, parsing or validating the stored manifest to admit or refuse an operation.
test("admission reads only the ready flag, whatever it decides", async () => {
  using database = temporaryDatabase();
  const store = await readyStore(database.path);
  try {
    using work = countWork();
    expect(admit(store, "first")).toBe("ok");
    expect(admit(store, "first")).toBe("replay");
    expect(admit(store, "second", true)).toBe("unavailable");
    expect(work.statements).toHaveLength(2);
    for (const sql of work.statements) expect(sql).not.toMatch(/manifest|generation|\*/);
    expect(work.parses()).toBe(0);
    expect(work.validations()).toBe(0);
  } finally {
    store.close();
  }
});

// Kills: consulting the workspace row before the in-memory conflict check has passed.
test("a conflicting operation is refused without a workspace read", async () => {
  using database = temporaryDatabase();
  const store = await readyStore(database.path);
  try {
    using work = countWork();
    expect(admit(store, "competing", true)).toBe("unavailable");
    expect(work.statements).toEqual([]);
  } finally {
    store.close();
  }
  expect(recordedIds(database.path)).toEqual([]);
});

// Kills: reporting a reused ID ahead of an unready workspace, or recording an ID that was refused.
test("an unready workspace is refused before a reused ID and records no ID", async () => {
  using database = temporaryDatabase();
  const store = await readyStore(database.path);
  try {
    expect(admit(store, "used")).toBe("ok");
    store.markWorkspaceUnready(grant.id);
    expect(admit(store, "used")).toBe("unavailable");
    expect(admit(store, "fresh")).toBe("unavailable");
    expect(recordedIds(database.path)).toEqual(["used"]);
    publish(store);
    expect(admit(store, "used")).toBe("replay");
    expect(admit(store, "fresh")).toBe("ok");
  } finally {
    store.close();
  }
});

// Kills: admitting on a missing row, on a flag other than one, or before recovery has completed.
test("admission fails closed without a valid ready flag", async () => {
  using database = temporaryDatabase();
  const store = await readyStore(database.path);
  try {
    const restarted = new LeaseStore(database.path, clock);
    expect(admit(restarted, "before-recovery")).toBe("unavailable");
    restarted.close();
    using write = new Database(database.path);
    write.run("PRAGMA ignore_check_constraints = ON");
    write.run("UPDATE workspaces SET ready = 2");
    expect(admit(store, "invalid-flag")).toBe("unavailable");
    write.run("DELETE FROM workspaces");
    expect(admit(store, "missing-row")).toBe("unavailable");
  } finally {
    store.close();
  }
  expect(recordedIds(database.path)).toEqual([]);
});

// Kills: reading the ready flag of an ended lease, whose row stays only as a hint for reuse.
test.each(["released", "preempted"])("a %s lease's retained row is not ready", async (ended) => {
  using database = temporaryDatabase();
  const store = await readyStore(database.path);
  try {
    using db = new Database(database.path);
    // The row of an ended lease stays only while its workspace tree does.
    db.run("UPDATE leases SET workspaceOwned = 1");
    expect(store.isWorkspaceReady(grant.id)).toBe(true);
    const end =
      ended === "released" ? store.release(grant.id, grant.client) : store.preempt(grant.id);
    expect(end.changed).toBe(true);
    expect(db.query("SELECT ready FROM workspaces").values()).toEqual([[1]]);
    expect(store.isWorkspaceReady(grant.id)).toBe(false);
  } finally {
    store.close();
  }
});

// Kills: parsing the manifest to admit, or restoring entries from a manifest that is not valid JSON.
test("an unreadable manifest does not affect admission and ends the lease at recovery", async () => {
  using database = temporaryDatabase();
  const store = await readyStore(database.path);
  using write = new Database(database.path);
  write.run("UPDATE workspaces SET manifest = '['");
  expect(admit(store, "first")).toBe("ok");
  store.close();
  const recovered = new LeaseStore(database.path, clock);
  try {
    expect(await recovered.recoverWorkspaces(() => ({}))).toEqual(new Map());
    expect(recovered.lookupLease(grant.id)).toMatchObject({
      state: "expired",
      reason: "workspace_row_corrupt",
    });
    expect(admit(recovered, "second")).toBe("lease_invalid");
  } finally {
    recovered.close();
  }
});

// Kills: validating a stored manifest more than once per recovery, or again for a later admission.
test("recovery validates a stored manifest once and later admissions never do", async () => {
  using database = temporaryDatabase();
  (await readyStore(database.path)).close();
  const store = new LeaseStore(database.path, clock);
  try {
    using work = countWork();
    const restored = await store.recoverWorkspaces(() => ({}));
    expect(restored.get(grant.id)).toEqual({ manifest, ready: true });
    expect(admit(store, "first")).toBe("ok");
    expect(admit(store, "first")).toBe("replay");
    expect(work.parses()).toBe(1);
    expect(work.validations()).toBe(1);
  } finally {
    store.close();
  }
});

// Kills: a manifest read anywhere on the service path of an exec, admitted or refused.
test("execs through the node service never parse or validate the stored manifest", async () => {
  await using f = await setup();
  const granted = await lease(f.service, f);
  await ready(f.service, granted);
  using write = new Database(f.path);
  write.run("UPDATE workspaces SET manifest = ?", [JSON.stringify(manifest)]);
  using work = countWork();
  expect((await run(f.service, granted)).sshExit).toBe(7);
  const replays = await Promise.all(Array.from({ length: 5 }, () => run(f.service, granted)));
  for (const replay of replays) refused(replay, "unavailable");
  expect(work.statements.length).toBeGreaterThan(0);
  expect(work.statements.filter((sql) => /SELECT[^;]*\bmanifest\b/.test(sql))).toEqual([]);
  expect(work.parses()).toBe(0);
  expect(work.validations()).toBe(0);
});
