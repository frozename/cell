import type { WorkspaceTreeUsage } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { WorkspaceGcDiagnostic } from "../src/workspace-gc.js";

import { PURGE_ATTEMPT_CAP, STUCK_RETRY_S } from "../src/workspace-gc-store.js";
import { collectUnderPressure, collectWorkspaces } from "../src/workspace-gc.js";
import { grant } from "./fixtures.js";
import {
  client,
  fixture,
  one,
  placement,
  policy,
  receipt,
  usage,
  zero,
} from "./workspace-gc-fixture.js";

type GcFixture = ReturnType<typeof fixture>;

function seedQuarantined(f: GcFixture, id: string, tree: WorkspaceTreeUsage): void {
  f.acquire(id);
  f.release(id);
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET movedTo = '.quarantine', tainted = 1 WHERE id = ?", [id]);
  f.qtrees.set(id, tree);
}

function seedInterruptedAdoption(f: GcFixture, donor: string, target: string): void {
  f.acquire(donor);
  f.release(donor);
  f.acquire(target);
  // Crash shape: the tree was renamed under the new id before the lease ended
  // without its ownership bit, leaving the donor claim pointing at it.
  using db = new Database(f.path, { strict: true });
  db.query("UPDATE leases SET movedTo = $target WHERE id = $donor").run({ target, donor });
  db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = ?", [target]);
  expect(f.store.release(target, client).changed).toBe(true);
  expect(f.store.markCleaned(target).changed).toBe(true);
}

// Kills: a quarantined row reaped by ordinary removal, never measured under
// .quarantine, or its usage left out of the response totals.
test("quarantined trees are measured under .quarantine, counted and purged", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  seedQuarantined(f, "suspect-2", { bytes: 8, inodes: 1 });
  const total = await collectWorkspaces(f.options);
  expect(total).toEqual({ removed: 2, bytes: usage.bytes + 8, inodes: usage.inodes + 1 });
  expect(f.qmeasurements).toEqual(["suspect", "suspect-2"]);
  expect(f.qremovals).toEqual(["suspect", "suspect-2"]);
  // The owned-remainder probe touches the lease name only; nothing is removed there.
  expect(f.measurements).toEqual(["suspect", "suspect-2"]);
  expect(f.removals).toEqual([]);
  expect(f.qtrees.size).toBe(0);
  expect(f.reap()).toHaveLength(2);
});

// Kills: an owned remainder at the lease name surviving a quarantine purge, so
// a fence-rejected lease's fresh tree leaks past GC. Each tree counts once.
test("a quarantined row's remaining owned tree is reaped too", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  f.trees.set("suspect", { bytes: 16, inodes: 4 });
  const total = await collectWorkspaces(f.options);
  expect(total).toEqual({
    removed: 2,
    bytes: usage.bytes + 16,
    inodes: usage.inodes + 4,
  });
  expect(f.qremovals).toEqual(["suspect"]);
  expect(f.removals).toEqual(["suspect"]);
  expect(f.trees.size).toBe(0);
});

// Kills: an unbounded purge retry, a silent purge failure, or a failing tree
// retried by every pass without waiting out a persisted backoff.
test("a failing quarantine purge is retried three times per pass, then backs off", async () => {
  using f = fixture();
  seedQuarantined(f, "stuck", usage);
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  f.backend.removeQuarantinedTree = (id): Promise<void> => {
    f.qremovals.push(id);
    return Promise.reject(new Error("unlink failed"));
  };
  const options = {
    ...f.options,
    onDiagnostic: (d: WorkspaceGcDiagnostic): void => void diagnostics.push(d),
  };
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(f.qremovals).toEqual(["stuck", "stuck", "stuck"]);
  expect(diagnostics).toEqual([{ kind: "quarantine-purge-failed", leaseId: "stuck" }]);
  // Not due yet: the next pass leaves the row alone.
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(f.qremovals).toHaveLength(3);
  // The durable receipt survives: once due, the pass retries without remeasuring.
  f.advance(60);
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(f.qremovals).toHaveLength(6);
  expect(f.qmeasurements).toEqual(["stuck"]);
  expect(diagnostics).toHaveLength(2);
});

// Kills: retrying a permanently failing tree on every pass instead of parking
// it, or parking it forever and silently so nothing ever reclaims it.
test("a parked quarantine purge is surfaced and retried at most once a day", async () => {
  using f = fixture();
  seedQuarantined(f, "stuck", usage);
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  f.backend.removeQuarantinedTree = (id): Promise<void> => {
    f.qremovals.push(id);
    return Promise.reject(new Error("unlink failed"));
  };
  const options = {
    ...f.options,
    onDiagnostic: (d: WorkspaceGcDiagnostic): void => void diagnostics.push(d),
  };
  for (let pass = 0; pass < PURGE_ATTEMPT_CAP; pass++) {
    expect(await collectWorkspaces(options)).toEqual(zero);
    f.advance(3600);
  }
  expect(diagnostics.at(-1)).toEqual({ kind: "quarantine-purge-stuck", leaseId: "stuck" });
  const tried = f.qremovals.length;
  expect(tried).toBe(3 * PURGE_ATTEMPT_CAP);
  // Parked: no retry before the slow schedule, but every pass still surfaces it.
  diagnostics.length = 0;
  f.advance(STUCK_RETRY_S - 3600 - 1);
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(f.qremovals).toHaveLength(tried);
  expect(diagnostics).toEqual([{ kind: "quarantine-purge-stuck", leaseId: "stuck" }]);
  using db = new Database(f.path, { strict: true });
  expect(db.query("SELECT attempts, stuck FROM workspace_purge").get()).toEqual({
    attempts: PURGE_ATTEMPT_CAP,
    stuck: 1,
  });
  // Once a day the parked row gets one more bounded pass.
  f.advance(1);
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(f.qremovals).toHaveLength(tried + 3);
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(f.qremovals).toHaveLength(tried + 3);
  expect(db.query("SELECT attempts, stuck FROM workspace_purge").get()).toEqual({
    attempts: PURGE_ATTEMPT_CAP + 1,
    stuck: 1,
  });
  // A purge that finally succeeds reaps the parked row and clears its backoff.
  f.backend.removeQuarantinedTree = (id): Promise<void> => {
    f.qtrees.delete(id);
    return Promise.resolve();
  };
  f.advance(STUCK_RETRY_S);
  expect(await collectWorkspaces(options)).toEqual(one);
  expect(db.query("SELECT * FROM workspace_purge").all()).toEqual([]);
});

// Kills: a client gc verb that keeps retrying after its request was aborted.
test("the purge retry loop stops as soon as the signal aborts", async () => {
  using f = fixture();
  seedQuarantined(f, "stuck", usage);
  const controller = new AbortController();
  f.backend.removeQuarantinedTree = (id): Promise<void> => {
    f.qremovals.push(id);
    controller.abort();
    return Promise.reject(new Error("unlink failed"));
  };
  expect(await collectWorkspaces({ ...f.options, signal: controller.signal })).toEqual(zero);
  expect(f.qremovals).toEqual(["stuck"]);
  // An aborted pass is not a failed attempt: the row is due again immediately.
  using db = new Database(f.path, { strict: true });
  expect(db.query("SELECT * FROM workspace_purge").all()).toEqual([]);
});

// Kills: marking the quarantine receipt reaped before the lease-name remainder is
// gone, so a remainder failure leaked <root>/<id> behind a terminal row.
test("a failed remainder removal keeps the quarantined row claimable", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  f.trees.set("suspect", { bytes: 16, inodes: 4 });
  const remove = f.backend.removeWorkspaceTree;
  f.backend.removeWorkspaceTree = (): Promise<void> => Promise.reject(new Error("busy"));
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  using db = new Database(f.path, { strict: true });
  expect(receipt(db, "suspect")).toEqual({ state: "claimed", bytes: null, inodes: null });
  f.backend.removeWorkspaceTree = remove;
  f.advance(60);
  expect(await collectWorkspaces(f.options)).toEqual({
    removed: 2,
    bytes: usage.bytes + 16,
    inodes: usage.inodes + 4,
  });
  expect(f.trees.size).toBe(0);
  expect(f.qtrees.size).toBe(0);
  expect(receipt(db, "suspect")).toMatchObject({ state: "reaped" });
});

// Kills: an absent quarantine tree ending the row before the lease name is checked,
// when the quarantine rename never landed but the row was quarantined anyway.
test("a quarantined row whose tree never left the lease name is still reaped", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  f.qtrees.delete("suspect");
  f.trees.set("suspect", usage);
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.removals).toEqual(["suspect"]);
  using db = new Database(f.path, { strict: true });
  expect(receipt(db, "suspect")).toEqual({ state: "absent", bytes: null, inodes: null });
});

// Kills: treating the quarantine purge itself as all-slot artifact proof, or skipping
// the separate proof operation because the quarantined tree is already absent.
test("an absent quarantined tree still gains separate artifact proof", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  f.qtrees.delete("suspect");
  f.trees.set("suspect", usage);
  expect(await collectWorkspaces({ ...f.options, reclaimProofs: true })).toEqual(one);
  expect(f.removals).toEqual(["suspect"]);
  expect(f.qremovals).toEqual([]);
  expect(f.sweeps).toEqual(["suspect"]);
  using db = new Database(f.path, { strict: true });
  expect(db.query("SELECT leaseId FROM workspace_reclaim_proof").all()).toEqual([
    { leaseId: "suspect" },
  ]);
});

// Kills: the quarantine pass touching rows GC already owns, or ordinary rows.
test("the quarantine pass never touches ordinary rows", async () => {
  using f = fixture();
  f.acquire("ordinary");
  f.release("ordinary");
  f.trees.set("ordinary", usage);
  seedQuarantined(f, "suspect", usage);
  f.advance(10);
  const total = await collectWorkspaces(f.options);
  expect(total).toEqual({ removed: 2, bytes: 2 * usage.bytes, inodes: 2 * usage.inodes });
  expect(f.removals).toEqual(["ordinary"]);
  expect(f.qmeasurements).toEqual(["suspect"]);
  expect(f.qremovals).toEqual(["suspect"]);
});

// Kills: a quarantined row claimed by another client's collection, leaking the
// suspect tree into a cross-tenant reap.
test("the quarantine pass is client-scoped like ordinary GC", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  f.acquire("other", "client-b");
  f.release("other", "client-b");
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET movedTo = '.quarantine', tainted = 1 WHERE id = 'other'");
  f.qtrees.set("other", usage);
  const total = await collectWorkspaces({ ...f.options, client: "client-b" });
  expect(total).toEqual({ removed: 1, ...usage });
  expect(f.qremovals).toEqual(["other"]);
  expect(f.qtrees.has("suspect")).toBe(true);
});

// Kills: a crash between the adopt rename and the ownership marker leaving the
// renamed tree at the new id forever, or leaving the donor claim dangling.
test("an interrupted adoption's orphan tree is reaped at the new id", async () => {
  using f = fixture();
  seedInterruptedAdoption(f, "donor", "target");
  f.trees.set("target", usage);
  const total = await collectWorkspaces(f.options);
  expect(total).toEqual({ removed: 1, ...usage });
  expect(f.removals).toEqual(["target"]);
  expect(f.trees.size).toBe(0);
  // Neither row is ever selectable again.
  using db = new Database(f.path, { strict: true });
  expect(db.query("SELECT state FROM workspace_gc WHERE leaseId = 'donor'").get()).toEqual({
    state: "absent",
  });
  expect(
    f.store
      .workspaceReuse({ retainS: policy.retainS })
      .claimForReuse(client, "check", grant.workspaceKey, "later", placement),
  ).toBeUndefined();
});

// Kills: treating an absent orphan as proof the rename landed, stranding the
// donor's claim while its tree waits at the original path.
test("an interrupted adoption with no renamed tree releases an unsuspected donor claim", async () => {
  using f = fixture();
  seedInterruptedAdoption(f, "donor", "target");
  f.trees.set("donor", usage); // rename never landed: the tree still sits at the donor path
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  using db = new Database(f.path, { strict: true });
  expect(db.query("SELECT movedTo, tainted FROM leases WHERE id = 'donor'").get()).toEqual({
    movedTo: null,
    tainted: null,
  });
  // Ordinary GC reaps the donor's own tree on the next pass.
  f.advance(10);
  expect(await collectWorkspaces(f.options)).toEqual({ removed: 1, ...usage });
  expect(f.removals).toEqual(["donor"]);
});

// Kills: a collector skipping quarantined rows entirely when under disk pressure.
test("pressure collection still purges quarantined trees", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  const total = await collectUnderPressure({
    ...f.options,
    thresholds: { minDiskGiB: 1 },
    measure: () => Promise.resolve({ freeDiskGiB: 0, freeInodesPct: 100 }),
  });
  expect(total).toEqual({ removed: 1, ...usage });
  expect(f.qremovals).toEqual(["suspect"]);
});

// Kills: a backend without quarantine ports being called, or the pass crashing
// on the absent capability.
test("a backend without quarantine ports skips the quarantine pass", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  const backend = {
    measureWorkspaceTree: f.backend.measureWorkspaceTree,
    removeWorkspaceTree: f.backend.removeWorkspaceTree,
  };
  expect(await collectWorkspaces({ ...f.options, resolveBackend: () => backend })).toEqual(zero);
  expect(f.qtrees.has("suspect")).toBe(true);
});
