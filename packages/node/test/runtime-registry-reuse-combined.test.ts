import type {
  IsolationBackend,
  WorkspaceAdoptionAttempt,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
} from "@cell/executor";

import {
  revalidateThenAdopt,
  WorkspaceAdoptionPreChange,
  WorkspaceMoveUnsettled,
} from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { lease } from "./node-service-fixture.js";
import {
  type Fixture,
  leaseRow,
  manifest,
  release,
  reuseService,
  shared,
  workspaceRow,
} from "./reuse-fixture.js";

type Attempt = (
  request: WorkspaceRevalidationRequest,
  newLeaseId: string,
) => Promise<WorkspaceAdoptionAttempt>;

/** What the combined fake saw: each step the node asked of the backend, in order. */
type Calls = { steps: string[]; reservedDuring: string[][]; attempt?: Attempt };

function reserved(path: string): string[] {
  using db = new Database(path);
  return db
    .query("SELECT leaseId FROM workspace_move ORDER BY leaseId")
    .all()
    .map((row) => (row as { leaseId: string }).leaseId);
}

/**
 * The fixture backend with the one-step adoption added. Its separate revalidate and adopt
 * steps are recorded, so a node that still calls them on an adopting acquire is caught; the
 * one-step adoption runs the same two steps through revalidateThenAdopt unless a test scripts
 * its outcome.
 */
async function combinedService(
  reuse: "on" | "revalidate-only",
  calls: Calls,
): Promise<Fixture & { [Symbol.asyncDispose](): Promise<void> }> {
  let path = "";
  const f = await reuseService(reuse, (deps) => ({
    resolveBackend: (flavour, classId): IsolationBackend | undefined => {
      const inner = deps.resolveBackend(flavour, classId);
      if (inner === undefined) return undefined;
      const revalidate = inner.revalidateWorkspace?.bind(inner);
      const adopt = inner.adoptWorkspaceTree?.bind(inner);
      if (revalidate === undefined || adopt === undefined) return inner;
      return {
        ...inner,
        revalidateWorkspace: (request): Promise<WorkspaceRevalidation> => {
          calls.steps.push("revalidate");
          return revalidate(request);
        },
        adoptWorkspaceTree: (donorId, newLeaseId, slot, limits): Promise<string> => {
          calls.steps.push("adopt");
          return adopt(donorId, newLeaseId, slot, limits);
        },
        revalidateAndAdoptWorkspaceTree: (
          request,
          newLeaseId,
          slot,
          limits,
        ): Promise<WorkspaceAdoptionAttempt> => {
          calls.steps.push("revalidate-and-adopt");
          calls.reservedDuring.push(reserved(path));
          return (
            calls.attempt?.(request, newLeaseId) ??
            revalidateThenAdopt(
              () => revalidate(request),
              () => adopt(request.leaseId, newLeaseId, slot, limits),
            )
          );
        },
      };
    },
  }));
  path = f.path;
  return f;
}

const clean = (): Promise<WorkspaceRevalidation> => Promise.resolve({ verdict: "clean", manifest });

// Kills: an adopting acquire that still revalidates and adopts in two backend steps when the
// backend offers one, or runs the one step without both names reserved.
test("a clean donor is adopted in one backend step with both names reserved", async () => {
  const calls: Calls = { steps: [], reservedDuring: [] };
  await using f = await combinedService("on", calls);
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  const grant = await lease(f.service, f, shared());
  expect(calls.steps).toEqual(["revalidate-and-adopt"]);
  expect(calls.reservedDuring).toEqual([[donor.leaseId, grant.leaseId].sort()]);
  expect(reserved(f.path)).toEqual([]);
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(false);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(workspaceRow(f.path, grant.leaseId)).toMatchObject({
    manifest: JSON.stringify(manifest),
    ready: 1,
  });
  expect(f.events.at(-1)).toEqual({
    kind: "workspace-adopt",
    leaseId: grant.leaseId,
    donorId: donor.leaseId,
    outcome: "adopted",
    verdict: "clean",
  });
});

// Kills: binding or keeping a donor the one-step adoption refused, or tainting it without
// quarantining its tree.
test("a refused donor is quarantined and the new lease starts fresh", async () => {
  const calls: Calls = { steps: [], reservedDuring: [] };
  await using f = await combinedService("on", calls);
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "tainted", reason: "hardlink", path: "linked" });
  const grant = await lease(f.service, f, shared());
  expect(calls.steps).toEqual(["revalidate-and-adopt"]);
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.quarantined.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(f.events.at(-1)).toEqual({
    kind: "workspace-adopt",
    leaseId: grant.leaseId,
    donorId: donor.leaseId,
    outcome: "rejected:hardlink",
    verdict: "tainted:hardlink",
  });
});

// Kills: a pre-change refusal from the one step tainting a donor it provably never touched.
test("a pre-change refusal from the one step releases the donor untainted", async () => {
  const calls: Calls = { steps: [], reservedDuring: [] };
  await using f = await combinedService("on", calls);
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  f.controls.adoptError = new WorkspaceAdoptionPreChange("slot quota mismatch");
  const grant = await lease(f.service, f, shared());
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, tainted: null });
  expect(f.events.at(-1)).toEqual({
    kind: "workspace-adopt",
    leaseId: grant.leaseId,
    donorId: donor.leaseId,
    outcome: "fallback-fresh",
    verdict: "clean",
  });
});

// Kills: dropping the reservations or releasing the donor after a one-step helper whose exit
// was never confirmed, so a late rename could land with no row pointing at it.
test("an unsettled one step keeps both names reserved and the adopter quarantined", async () => {
  const calls: Calls = {
    steps: [],
    reservedDuring: [],
    attempt: () =>
      Promise.resolve({ kind: "failed", error: new WorkspaceMoveUnsettled("helper timed out") }),
  };
  await using f = await combinedService("on", calls);
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  const grant = await lease(f.service, f, shared());
  expect(reserved(f.path)).toEqual([donor.leaseId, grant.leaseId].sort());
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: grant.leaseId });
  expect(leaseRow(f.path, grant.leaseId)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(f.events.at(-1)).toEqual({
    kind: "workspace-adopt",
    leaseId: grant.leaseId,
    donorId: donor.leaseId,
    outcome: "fallback-fresh",
  });
});

// Kills: treating a settled one-step failure, or a one step that rejects, as a refusal that
// changed nothing: the rename may have landed, so the adopter name is measured first and a
// tree found there is quarantined, never left for the fresh mkdir to fail on unrecorded.
test.each<[string, (landed: () => void) => Promise<WorkspaceAdoptionAttempt>]>([
  [
    "a settled failure",
    (landed): Promise<WorkspaceAdoptionAttempt> => {
      landed();
      return Promise.resolve({ kind: "failed", error: new Error("fsync after rename failed") });
    },
  ],
  [
    "a rejection",
    (landed): Promise<WorkspaceAdoptionAttempt> => {
      landed();
      return Promise.reject(new Error("one step failed"));
    },
  ],
])("%s whose rename landed quarantines the adopter's tree", async (_name, outcome) => {
  const calls: Calls = { steps: [], reservedDuring: [] };
  await using f = await combinedService("on", calls);
  calls.attempt = (request, newLeaseId): Promise<WorkspaceAdoptionAttempt> =>
    outcome(() => {
      f.controls.workspaces.delete(request.leaseId);
      f.controls.workspaces.add(newLeaseId);
    });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  const grant = await lease(f.service, f, shared());
  expect(reserved(f.path)).toEqual([]);
  expect(f.controls.quarantined.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: grant.leaseId });
  expect(leaseRow(f.path, grant.leaseId)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.events.at(-1)).toMatchObject({ outcome: "fallback-fresh" });
});

// Kills: a settled one-step failure whose rename provably did not land keeping the donor
// claimable, or quarantining an adopter tree that was never there.
test("a settled failure with no adopter tree releases the donor tainted", async () => {
  const calls: Calls = {
    steps: [],
    reservedDuring: [],
    attempt: () => Promise.resolve({ kind: "failed", error: new Error("helper crashed") }),
  };
  await using f = await combinedService("on", calls);
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  const grant = await lease(f.service, f, shared());
  expect(f.controls.quarantined.size).toBe(0);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, tainted: 1 });
  expect(f.events.at(-1)).toEqual({
    kind: "workspace-adopt",
    leaseId: grant.leaseId,
    donorId: donor.leaseId,
    outcome: "fallback-fresh",
  });
});

// Kills: revalidate-only mode renaming a donor through the one-step adoption.
test("revalidate-only never takes the one-step adoption", async () => {
  const calls: Calls = { steps: [], reservedDuring: [] };
  await using f = await combinedService("revalidate-only", calls);
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  await lease(f.service, f, shared());
  expect(calls.steps).toEqual(["revalidate"]);
  expect(f.controls.adoptions).toEqual([]);
  expect(f.events.at(-1)).toMatchObject({ outcome: "skipped:revalidate-only", verdict: "clean" });
});
