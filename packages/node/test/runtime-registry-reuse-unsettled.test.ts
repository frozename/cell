import type { WorkspaceRevalidation } from "@cell/executor";

import { WorkspaceMoveUnsettled } from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { INFLIGHT_MOVE_GRACE_S } from "../src/workspace-gc-moves.js";
import { lease } from "./node-service-fixture.js";
import {
  collect,
  type Fixture,
  leaseRow,
  manifest,
  release,
  reuseService,
  shared,
} from "./reuse-fixture.js";

const clean = (): Promise<WorkspaceRevalidation> => Promise.resolve({ verdict: "clean", manifest });
const tainted = (): Promise<WorkspaceRevalidation> =>
  Promise.resolve({ verdict: "tainted", reason: "protected-component", path: ".git" });
const timedOut = (): Error => new WorkspaceMoveUnsettled("helper timed out");

function landLateMoves(f: Fixture): void {
  for (const move of f.controls.lateMoves.splice(0)) move();
}

function newestLease(path: string): string {
  using db = new Database(path);
  const row = db.query("SELECT id FROM leases ORDER BY createdAtS DESC, rowid DESC LIMIT 1").get();
  return (row as { id: string }).id;
}

function gcState(path: string, id: string): unknown {
  using db = new Database(path);
  return db.query("SELECT state FROM workspace_gc WHERE leaseId = ?").get(id);
}

function remainderState(path: string, id: string): unknown {
  using db = new Database(path);
  return db.query("SELECT state FROM workspace_remainder WHERE leaseId = ?").get(id);
}

function reserved(path: string): string[] {
  using db = new Database(path);
  return db
    .query("SELECT leaseId FROM workspace_move ORDER BY leaseId")
    .all()
    .map((row) => (row as { leaseId: string }).leaseId);
}

async function collectUntilEmpty(f: Fixture): Promise<void> {
  // A helper whose exit was never confirmed reserves its names for the grace period.
  f.base.state.now += INFLIGHT_MOVE_GRACE_S + 1;
  // Each pass settles what the previous one handed over; a bounded few suffice.
  for (let pass = 0; pass < 4; pass += 1) await collect(f);
  expect(reserved(f.path)).toEqual([]);
  expect([...f.controls.workspaces]).toEqual([]);
  expect([...f.controls.quarantined]).toEqual([]);
}

// Kills: measuring the adopter name right after a timed-out helper, seeing it
// absent and releasing the donor, so a late rename landed at <root>/<adopter>
// with no row pointing at it and the fresh mkdir failing behind it.
test("a timed-out adopt whose rename lands late keeps every tree on a GC path", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  f.controls.adoptError = timedOut();
  f.controls.lateRename = true;
  f.controls.beforeMkdir = (): void => {
    landLateMoves(f);
  };
  const result = await f.service.control.acquire(f.base.auth(shared(), { client: "client" }));
  expect(result.ok && result.data.ok).toBe(false);
  const adopter = newestLease(f.path);
  expect(f.controls.adoptions).toEqual([[donor.leaseId, adopter]]);
  // The late rename took the lease name; the fresh mkdir never replaced it.
  expect(f.controls.workspaces.has(adopter)).toBe(true);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(false);
  // Nothing was released on an unproven absence: the claim stays for the
  // stale-claim pass and the adopter row is quarantined for GC.
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: adopter });
  expect(leaseRow(f.path, adopter)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(f.events.at(-1)).toMatchObject({ outcome: "fallback-fresh" });
  {
    using db = new Database(f.path);
    db.run("UPDATE leases SET cleanupPending = 0 WHERE id = ?", [adopter]);
  }
  await collectUntilEmpty(f);
  expect(gcState(f.path, donor.leaseId)).toEqual({ state: "absent" });
});

// Kills: the same early measurement when the late rename comes after the fresh
// mkdir: the exclusive rename is refused and the donor tree stays reapable.
test("a timed-out adopt whose late rename meets the fresh directory never replaces it", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  f.controls.adoptError = timedOut();
  f.controls.lateRename = true;
  const grant = await lease(f.service, f, shared());
  landLateMoves(f);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: grant.leaseId });
  expect(leaseRow(f.path, grant.leaseId)).toMatchObject({
    movedTo: ".quarantine",
    workspaceOwned: 1,
  });
  await release(f, grant.leaseId);
  await collectUntilEmpty(f);
});

// Kills: measuring .quarantine right after a timed-out quarantine helper, seeing
// it absent and releasing the donor, so the late rename left a tree in
// .quarantine with no quarantine row.
test("a timed-out quarantine whose rename lands late stays on the quarantine path", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = tainted;
  f.controls.quarantineError = timedOut();
  f.controls.lateRename = true;
  const grant = await lease(f.service, f, shared());
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(reserved(f.path)).toEqual([donor.leaseId]);
  // A GC cycle inside the grace period leaves the reserved name alone, so the
  // rename that lands after it still finds its tree on a GC path.
  await collect(f);
  expect(remainderState(f.path, donor.leaseId)).toBeNull();
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  landLateMoves(f);
  expect(f.controls.quarantined.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  await release(f, grant.leaseId);
  await collectUntilEmpty(f);
});

// Kills: a stale-claim or quarantine pass that waits only for the adopter lease
// to end: with the helper still alive after the adopter and a full GC cycle, the
// adopter's name was settled absent and the late rename then stranded the donor
// tree at <root>/<adopter> with no row pointing at it.
test("an unconfirmed adopt helper keeps the adopter name reserved through a GC cycle", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  f.controls.adoptError = timedOut();
  f.controls.lateRename = true;
  const grant = await lease(f.service, f, shared());
  expect(reserved(f.path)).toEqual([donor.leaseId, grant.leaseId].toSorted());
  await release(f, grant.leaseId);
  await collect(f);
  // Nothing about either name was measured, removed or settled.
  expect(remainderState(f.path, grant.leaseId)).toBeNull();
  expect(gcState(f.path, grant.leaseId)).toBeNull();
  expect(gcState(f.path, donor.leaseId)).toBeNull();
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: grant.leaseId });
  // The exclusive rename still cannot replace the adopter's own directory.
  landLateMoves(f);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  await collectUntilEmpty(f);
  expect(remainderState(f.path, grant.leaseId)).toEqual({ state: "reaped" });
});

// Kills: clearing a reservation on the clock alone, without the measurement of
// both of the name's paths that lets every other pass see where the tree is.
test("a reservation outlives its grace period until both paths measure", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = tainted;
  f.controls.quarantineError = timedOut();
  await lease(f.service, f, shared());
  f.base.state.now += INFLIGHT_MOVE_GRACE_S + 1;
  await collect(f, new Set([donor.leaseId]));
  expect(reserved(f.path)).toEqual([donor.leaseId]);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  await collect(f);
  expect(reserved(f.path)).toEqual([]);
});

// Kills: keeping a reservation after a helper whose exit was confirmed (it was
// stopped and its process group reaped), which would delay GC for nothing, or
// skipping the immediate measurement that such a confirmed exit allows.
test("a move helper confirmed dead releases its reservation and is located at once", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  f.controls.adoptError = new Error("adopt helper timed out and was stopped");
  f.controls.renameLands = true;
  const grant = await lease(f.service, f, shared());
  // The rename landed before the helper was stopped: the tree is found at the
  // adopter name right away and quarantined, and a fresh tree takes the name.
  const adopter = grant.leaseId;
  expect(reserved(f.path)).toEqual([]);
  expect(f.controls.workspaces.has(adopter)).toBe(true);
  expect(f.controls.quarantined.has(adopter)).toBe(true);
  expect(leaseRow(f.path, adopter)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
});
