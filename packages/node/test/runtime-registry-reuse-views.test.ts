import type {
  RevalidationRow,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
} from "@cell/executor";

import { revalidateWorkspaceTree, WorkPacer } from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { lease, ready } from "./node-service-fixture.js";
import {
  type Fixture,
  leaseRow,
  release,
  reuseService,
  shared,
  workspaceRow,
} from "./reuse-fixture.js";

const protectedNames = new Set(["node_modules", ".git"]);
const isProtected = (component: string): boolean => protectedNames.has(component);

function bindViews(f: Fixture, leaseId: string, members: readonly string[]): void {
  using db = new Database(f.path);
  db.run(
    `INSERT INTO dependency_views (leaseId, client, namespace, cacheKey, members)
    VALUES (?, 'client', ?, ?, ?)`,
    [leaseId, "a".repeat(64), "b".repeat(64), JSON.stringify(members)],
  );
}

function viewsOf(f: Fixture, leaseId: string): unknown {
  using db = new Database(f.path);
  return (
    db.query("SELECT views FROM workspace_views WHERE leaseId = ?").get(leaseId) as {
      views: unknown;
    } | null
  )?.views;
}

function mountpoint(path: string, empty: boolean): RevalidationRow {
  return { path, type: "protected", node: "directory", empty };
}

/** A donor whose lease bound `members` and committed a ready manifest, then ended. */
async function donorWithViews(f: Fixture, members: readonly string[]): Promise<string> {
  const donor = await lease(f.service, f, shared());
  await ready(f.service, donor);
  bindViews(f, donor.leaseId, members);
  await release(f, donor.leaseId);
  return donor.leaseId;
}

/** Revalidate with the real lattice over the given walk rows; records the request. */
function revalidateRows(
  f: Fixture,
  rows: RevalidationRow[],
  seen: WorkspaceRevalidationRequest[],
): void {
  f.controls.revalidate = async (request): Promise<WorkspaceRevalidation> => {
    seen.push(request);
    return await Promise.resolve(
      await revalidateWorkspaceTree(
        rows,
        request.manifest,
        request.managedViews,
        isProtected,
        new WorkPacer(() => undefined),
      ),
    );
  };
}

// Kills: forgetting a monorepo donor's member views at lease end, so the empty
// <member>/node_modules mountpoint its unit left behind taints every donor.
test("a donor's empty member mountpoint is adopted when its view was recorded", async () => {
  await using f = await reuseService("on");
  const donorId = await donorWithViews(f, ["packages/a"]);
  expect(workspaceRow(f.path, donorId)).toMatchObject({ ready: 1 });
  expect(viewsOf(f, donorId)).toBe('["packages/a"]');
  const seen: WorkspaceRevalidationRequest[] = [];
  revalidateRows(
    f,
    [mountpoint("node_modules", true), mountpoint("packages/a/node_modules", true)],
    seen,
  );
  const grant = await lease(f.service, f, shared());
  expect(seen.map((request) => request.managedViews)).toEqual([["packages/a"]]);
  expect(f.controls.adoptions).toEqual([[donorId, grant.leaseId]]);
  expect(f.events.at(-1)).toMatchObject({ outcome: "adopted", verdict: "clean" });
  // The record is spent on the donor and travels with the tree, unbound.
  expect(workspaceRow(f.path, donorId)).toBeNull();
  expect(viewsOf(f, donorId)).toBeUndefined();
  expect(viewsOf(f, grant.leaseId)).toBe('["packages/a"]');
  // The adopter ends without binding a view: its retained record still names
  // the inherited mountpoint, so the next generation adopts it too.
  await release(f, grant.leaseId);
  expect(viewsOf(f, grant.leaseId)).toBe('["packages/a"]');
  const next = await lease(f.service, f, shared());
  expect(seen.at(-1)?.managedViews).toEqual(["packages/a"]);
  expect(f.controls.adoptions.at(-1)).toEqual([grant.leaseId, next.leaseId]);
});

// Kills: accepting content under a recorded member's node_modules, or any
// mountpoint for a member the donor never bound.
test.each<[string, RevalidationRow]>([
  ["a non-empty recorded member mountpoint", mountpoint("packages/a/node_modules", false)],
  ["an unrecorded member mountpoint", mountpoint("packages/b/node_modules", true)],
  ["a nested path under a recorded member", mountpoint("packages/a/x/node_modules", true)],
])("%s still taints the donor", async (_name, row) => {
  await using f = await reuseService("on");
  const donorId = await donorWithViews(f, ["packages/a"]);
  const seen: WorkspaceRevalidationRequest[] = [];
  revalidateRows(f, [row], seen);
  const grant = await lease(f.service, f, shared());
  expect(seen.map((request) => request.managedViews)).toEqual([["packages/a"]]);
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.quarantined.has(donorId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.events.at(-1)).toMatchObject({ verdict: "tainted:protected-component" });
  // Quarantine forgets the hint and the recorded views together.
  expect(leaseRow(f.path, donorId)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(workspaceRow(f.path, donorId)).toBeNull();
  expect(viewsOf(f, donorId)).toBeUndefined();
});

// Kills: keeping views for a row that is not a retained reuse hint, or reading
// a non-text entry as a member view.
test("views are kept only with a retained hint and non-text entries are dropped", async () => {
  await using f = await reuseService("on");
  const unready = await lease(f.service, f, shared());
  bindViews(f, unready.leaseId, ["packages/a"]);
  await release(f, unready.leaseId);
  expect(workspaceRow(f.path, unready.leaseId)).toBeNull();
  expect(viewsOf(f, unready.leaseId)).toBeUndefined();
  const donorId = await donorWithViews(f, ["packages/a"]);
  {
    using db = new Database(f.path);
    db.run(`UPDATE workspace_views SET views = '[1, "packages/b"]' WHERE leaseId = ?`, [donorId]);
  }
  const seen: WorkspaceRevalidationRequest[] = [];
  revalidateRows(f, [], seen);
  await lease(f.service, f, shared());
  expect(seen.map((request) => request.managedViews)).toEqual([["packages/b"]]);
});
