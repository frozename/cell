import type { WorkspaceTreeUsage } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { collectWorkspaces } from "../src/workspace-gc.js";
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

function claim(f: GcFixture, donor: string, target: string): void {
  using db = new Database(f.path, { strict: true });
  db.query("UPDATE leases SET movedTo = $target WHERE id = $donor").run({ target, donor });
}

function seedOrphan(f: GcFixture, donor: string, target: string): void {
  f.acquire(donor);
  f.release(donor);
  f.acquire(target);
  claim(f, donor, target);
  // Crash shape: the rename landed under the new id before its ownership bit.
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = ?", [target]);
  expect(f.store.release(target, client).changed).toBe(true);
  expect(f.store.markCleaned(target).changed).toBe(true);
}

// A claim that leaked while the adopter went on fresh (owned) and then ended.
function seedLeakedClaim(f: GcFixture, donor: string, target: string, end = true): void {
  f.acquire(donor);
  f.release(donor);
  f.acquire(target);
  claim(f, donor, target);
  if (end) f.release(target);
}

function row(f: GcFixture, id: string): unknown {
  using db = new Database(f.path, { strict: true });
  return db.query("SELECT movedTo, tainted FROM leases WHERE id = ?").get(id);
}

// Kills: inserting or claiming a lease as workspace-owned before its tree exists,
// or tainting its donor when the absent target proves the rename never ran.
test("a crashed claim target stays treeless and its donor stays selectable", async () => {
  using f = fixture();
  f.acquire("donor");
  f.trees.set("donor", usage);
  f.release("donor");
  f.advance(1);
  f.acquireUnprovisioned("treeless");
  const reuse = f.store.workspaceReuse(policy);
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "treeless", placement)?.donorId,
  ).toBe("donor");
  f.release("treeless");
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(row(f, "donor")).toEqual({ movedTo: null, tainted: null });
  {
    using db = new Database(f.path, { strict: true });
    expect(db.query("SELECT workspaceOwned FROM leases WHERE id = 'treeless'").get()).toEqual({
      workspaceOwned: 0,
    });
  }
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next", placement)?.donorId).toBe(
    "donor",
  );
});

// Kills: persisting a newly acquired lease as owned until a provisioning path runs.
test("a newer unprovisioned lease cannot donate after restart, even before GC", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  f.advance(1);
  f.acquireUnprovisioned("treeless");
  f.release("treeless");
  f.restart();
  expect(
    f.store
      .workspaceReuse(policy)
      .claimForReuse(client, "check", grant.workspaceKey, "next", placement)?.donorId,
  ).toBe("donor");
});

// Kills: treating a modern lease's provisioning window as a legacy unit and
// blocking every donor claim behind it.
test("an unowned lease with a stored grant does not block reuse as legacy", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  f.acquireUnprovisioned("provisioning");
  {
    using db = new Database(f.path, { strict: true });
    db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = 'provisioning'");
  }
  expect(
    f.store
      .workspaceReuse(policy)
      .claimForReuse(client, "check", grant.workspaceKey, "next", placement)?.donorId,
  ).toBe("donor");
});

// Kills: two concurrent passes both crediting the same orphan from a read-only claim.
test("concurrent passes credit an interrupted adoption once", async () => {
  using f = fixture();
  seedOrphan(f, "donor", "target");
  f.trees.set("target", usage);
  const measure = f.backend.measureWorkspaceTree;
  const both = Promise.withResolvers<undefined>();
  let waiting = 0;
  f.backend.measureWorkspaceTree = async (id): Promise<WorkspaceTreeUsage | undefined> => {
    if (id === "target" && ++waiting === 2) both.resolve(undefined);
    if (id === "target") await both.promise;
    return await measure(id);
  };
  const [first, second] = await Promise.all([
    collectWorkspaces(f.options),
    collectWorkspaces(f.options),
  ]);
  expect(first.removed + second.removed).toBe(1);
  expect(first.bytes + second.bytes).toBe(usage.bytes);
  using db = new Database(f.path, { strict: true });
  expect(receipt(db, "target")).toMatchObject({ state: "reaped" });
  expect(receipt(db, "donor")).toMatchObject({ state: "absent" });
});

// Kills: one unmeasurable orphan blocking every later orphan in the pass.
test("a failing orphan is skipped and later orphans are still reaped", async () => {
  using f = fixture();
  seedOrphan(f, "donor-1", "target-1");
  f.advance(1);
  seedOrphan(f, "donor-2", "target-2");
  f.trees.set("target-1", usage);
  f.trees.set("target-2", usage);
  const measure = f.backend.measureWorkspaceTree;
  f.backend.measureWorkspaceTree = (id): Promise<WorkspaceTreeUsage | undefined> =>
    id === "target-1" ? Promise.reject(new Error("stat failed")) : measure(id);
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.trees.has("target-1")).toBe(true);
  expect(f.trees.has("target-2")).toBe(false);
  // The failed orphan keeps its receipt and is retried by the next pass.
  f.backend.measureWorkspaceTree = measure;
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.trees.size).toBe(0);
});

// Kills: a leaked claim whose donor tree never moved staying hidden from every pass.
test("a leaked claim with the donor tree in place is released to ordinary GC", async () => {
  using f = fixture();
  seedLeakedClaim(f, "donor", "target");
  f.trees.set("donor", usage);
  f.trees.set("target", { bytes: 8, inodes: 1 });
  await collectWorkspaces(f.options);
  expect(row(f, "donor")).toEqual({ movedTo: null, tainted: 1 });
  // The adopter's own tree is never measured or removed through the donor.
  expect(f.removals).not.toContain("target");
  f.advance(10);
  await collectWorkspaces(f.options);
  expect(f.removals).toContain("donor");
  expect(f.trees.has("donor")).toBe(false);
});

// Kills: releasing the claim on target absence alone, or requiring a fresh target
// measurement after restart instead of using the durable absence receipt.
test("an absent target keeps its claim until the donor can be located", async () => {
  using f = fixture();
  seedOrphan(f, "donor", "target");
  f.trees.set("donor", usage);
  const measure = f.backend.measureWorkspaceTree;
  f.backend.measureWorkspaceTree = (id): Promise<WorkspaceTreeUsage | undefined> =>
    id === "donor" ? Promise.reject(new Error("stat failed")) : measure(id);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(row(f, "donor")).toEqual({ movedTo: "target", tainted: null });
  {
    using db = new Database(f.path, { strict: true });
    expect(receipt(db, "target")).toMatchObject({ state: "absent" });
  }

  f.restart();
  f.backend.measureWorkspaceTree = measure;
  f.measurements.length = 0;
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.measurements).toEqual(["donor"]);
  expect(row(f, "donor")).toEqual({ movedTo: null, tainted: null });
});

// Kills: dropping a journaled donor-side verdict when the absent target is settled.
test("an absent claim target does not clear its donor's recorded suspicion", async () => {
  using f = fixture();
  seedOrphan(f, "donor", "target");
  f.trees.set("donor", usage);
  f.store.workspaceReuse(policy).taintClaim("donor", "target");
  f.restart();
  await collectWorkspaces(f.options);
  expect(row(f, "donor")).toEqual({ movedTo: null, tainted: 1 });
});

// Kills: releasing a claim after checking the absent target but before checking quarantine.
test("a donor quarantined before the adopter provisioned remains quarantined", async () => {
  using f = fixture();
  seedOrphan(f, "donor", "target");
  f.qtrees.set("donor", usage);
  f.store.workspaceReuse(policy).taintClaim("donor", "target");
  f.restart();
  await collectWorkspaces(f.options);
  expect(row(f, "donor")).toEqual({ movedTo: ".quarantine", tainted: 1 });
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.qtrees.size).toBe(0);
});

// Kills: touching a donor whose adopter is still live.
test("a claim held by a live adopter is never touched", async () => {
  using f = fixture();
  seedLeakedClaim(f, "donor", "target", false);
  f.trees.set("donor", usage);
  f.advance(10);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.measurements).not.toContain("donor");
  expect(row(f, "donor")).toEqual({ movedTo: "target", tainted: null });
});

// Kills: losing a donor tree whose quarantine rename landed before the claim leaked.
test("a leaked claim whose donor tree sits in quarantine is purged there", async () => {
  using f = fixture();
  seedLeakedClaim(f, "donor", "target");
  f.qtrees.set("donor", usage);
  await collectWorkspaces(f.options);
  expect(row(f, "donor")).toEqual({ movedTo: ".quarantine", tainted: 1 });
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.qtrees.size).toBe(0);
});

// Kills: a completed or vanished claim lingering forever without a terminal receipt,
// or an unmeasurable donor treated as absent.
test("a claim whose donor tree is gone gets a terminal receipt", async () => {
  using f = fixture();
  seedLeakedClaim(f, "donor", "target");
  const measure = f.backend.measureWorkspaceTree;
  f.backend.measureWorkspaceTree = (id): Promise<WorkspaceTreeUsage | undefined> =>
    id === "donor" ? Promise.reject(new Error("stat failed")) : measure(id);
  await collectWorkspaces(f.options);
  using db = new Database(f.path, { strict: true });
  expect(receipt(db, "donor")).toBeNull();
  expect(row(f, "donor")).toEqual({ movedTo: "target", tainted: null });
  f.backend.measureWorkspaceTree = measure;
  await collectWorkspaces(f.options);
  expect(receipt(db, "donor")).toEqual({ state: "absent", bytes: null, inodes: null });
});

// Kills: an adopted donor's stage residue and publish marker never being swept,
// because its own removal never runs; or sweeping the adopter's stage key.
test("a settled donor claim sweeps only the donor's stage key first", async () => {
  using f = fixture();
  seedLeakedClaim(f, "donor", "target");
  f.backend.sweepWorkspaceStage = (): Promise<void> => Promise.reject(new Error("busy"));
  await collectWorkspaces(f.options);
  using db = new Database(f.path, { strict: true });
  // A failed sweep keeps the claim for the next pass instead of ending it.
  expect(receipt(db, "donor")).toBeNull();
  f.backend.sweepWorkspaceStage = (id): Promise<void> => {
    f.sweeps.push(id);
    return Promise.resolve();
  };
  await collectWorkspaces(f.options);
  expect(f.sweeps).toEqual(["donor"]);
  expect(receipt(db, "donor")).toEqual({ state: "absent", bytes: null, inodes: null });
});

// Kills: treating an omitted donor sweep as a successful artifact proof while still
// preserving the existing terminal GC receipt for backends without that optional port.
test("an unsupported donor sweep leaves artifact proof unwritten", async () => {
  using f = fixture();
  seedLeakedClaim(f, "donor", "target");
  const backend = {
    measureWorkspaceTree: f.backend.measureWorkspaceTree,
    removeWorkspaceTree: f.backend.removeWorkspaceTree,
    measureQuarantinedTree: (id: string): Promise<WorkspaceTreeUsage | undefined> =>
      f.backend.measureQuarantinedTree?.(id) ?? Promise.resolve(undefined),
  };
  expect(
    await collectWorkspaces({
      ...f.options,
      reclaimProofs: true,
      resolveBackend: () => backend,
    }),
  ).toEqual(zero);
  using db = new Database(f.path, { strict: true });
  expect(receipt(db, "donor")).toEqual({ state: "absent", bytes: null, inodes: null });
  expect(db.query("SELECT leaseId FROM workspace_reclaim_proof").all()).toEqual([]);
});

// Kills: skipping donor artifact proof because the stale-claim pass ignores a terminal
// measurement-only receipt, or upgrading that receipt instead of keeping proof separate.
test("a legacy measurement-only donor receipt gains separate artifact proof", async () => {
  using f = fixture();
  seedLeakedClaim(f, "donor", "target");
  using db = new Database(f.path, { strict: true });
  db.run("INSERT INTO workspace_gc (leaseId, state, atS) VALUES ('donor', 'absent', 100)");
  expect(await collectWorkspaces({ ...f.options, reclaimProofs: true })).toEqual(zero);
  expect(f.sweeps).toEqual(["donor"]);
  expect(receipt(db, "donor")).toEqual({ state: "absent", bytes: null, inodes: null });
  expect(db.query("SELECT leaseId FROM workspace_reclaim_proof").all()).toEqual([
    { leaseId: "donor" },
  ]);
});

// Kills: an unresolvable quarantine location treated as proof the donor is gone.
test("an unknown quarantine location never ends a donor claim", async () => {
  using f = fixture();
  seedLeakedClaim(f, "donor", "target");
  f.backend.measureQuarantinedTree = (): Promise<WorkspaceTreeUsage | undefined> =>
    Promise.reject(new Error("quarantine unresolvable"));
  await collectWorkspaces(f.options);
  using db = new Database(f.path, { strict: true });
  expect(receipt(db, "donor")).toBeNull();
  expect(row(f, "donor")).toEqual({ movedTo: "target", tainted: null });
  expect(f.sweeps).toEqual([]);
});

// Kills: an interrupted adoption's donor marked absent with its stage residue left behind.
test("an interrupted adoption sweeps its donors' stage keys before reaping", async () => {
  using f = fixture();
  seedOrphan(f, "donor", "target");
  f.trees.set("target", usage);
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.sweeps).toEqual(["donor"]);
  using db = new Database(f.path, { strict: true });
  expect(receipt(db, "donor")).toMatchObject({ state: "absent" });
});
