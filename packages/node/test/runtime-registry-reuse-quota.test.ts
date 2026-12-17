import type { WorkspaceRevalidation, WorkspaceStorageBudget } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { DONOR_USAGE_TTL_S } from "../src/workspace-reuse-store.js";
import { lease } from "./node-service-fixture.js";
import { leaseRow, manifest, release, reuseService, shared, stash } from "./reuse-fixture.js";

type Fixture = Awaited<ReturnType<typeof reuseService>>;

/**
 * Acquire and release a lease on the shared key, then record its tree as
 * collected, so the original donor stays the newest donor on the key.
 */
async function acquireOnce(f: Fixture): Promise<string> {
  const grant = await lease(f.service, f, shared());
  await release(f, grant.leaseId);
  using db = new Database(f.path);
  db.run("INSERT INTO workspace_gc (leaseId, state, atS) VALUES (?, 'absent', ?)", [
    grant.leaseId,
    f.base.state.now,
  ]);
  return grant.leaseId;
}

// Kills: re-walking an over-quota donor's whole tree on every acquire on its key,
// and trusting a cached measurement past its window or under a larger budget.
test("an over-quota donor is measured once per window and re-measured when the budget grows", async () => {
  let budget: WorkspaceStorageBudget = { bytes: stash.bytes - 1, entries: stash.inodes };
  await using f = await reuseService("on", {
    runtimeOptions: () => ({ workspaceStorageRemaining: (): WorkspaceStorageBudget => budget }),
  });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  const measured: string[] = [];
  f.controls.onMeasure = (id): Promise<undefined> => {
    measured.push(id);
    return Promise.resolve(undefined);
  };
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  await acquireOnce(f);
  await acquireOnce(f);
  expect(measured).toEqual([donor.leaseId]);
  expect(f.events.slice(-2).map(({ outcome }) => outcome)).toEqual([
    "skipped:over-quota",
    "skipped:over-quota",
  ]);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, tainted: null });
  f.base.state.now += DONOR_USAGE_TTL_S;
  await acquireOnce(f);
  expect(measured).toEqual([donor.leaseId, donor.leaseId]);
  // A cached size never adopts: a budget it now fits re-measures before binding.
  budget = { bytes: stash.bytes, entries: stash.inodes };
  const adopter = await acquireOnce(f);
  expect(measured).toEqual([donor.leaseId, donor.leaseId, donor.leaseId]);
  expect(f.controls.adoptions).toEqual([[donor.leaseId, adopter]]);
});
