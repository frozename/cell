import type { WorkspaceRevalidation } from "@cell/executor";

import { expect, test } from "bun:test";

import { LeaseStore } from "../src/lease-store.js";
import { lease } from "./node-service-fixture.js";
import { collect, leaseRow, manifest, release, reuseService, shared } from "./reuse-fixture.js";

function claimOther(
  f: Awaited<ReturnType<typeof reuseService>>,
  donorId: string,
): string | undefined {
  const row = leaseRow(f.path, donorId);
  const store = new LeaseStore(f.path, () => f.base.state.now);
  try {
    return store
      .workspaceReuse({ retainS: 600 })
      .claimForReuse(
        String(row["client"]),
        row["kind"] as "check",
        String(row["workspaceKey"]),
        "other-adopter",
        { flavour: String(row["flavour"]), classId: String(row["class"]) },
      )?.donorId;
  } finally {
    store.close();
  }
}

// Kills: an in-flight adoption (its row unowned while the helper runs) reading
// as a live legacy unit, which stops every reuse claim and GC pass on the node.
test("other claims and GC passes proceed while an adoption is in flight", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  const claimable = await lease(f.service, f, shared({ requirements: { repoKey: "repo-2" } }));
  await release(f, claimable.leaseId);
  const reapable = await lease(f.service, f, shared({ requirements: { repoKey: "repo-3" } }));
  await release(f, reapable.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  const entered = Promise.withResolvers<undefined>();
  const hold = Promise.withResolvers<undefined>();
  f.controls.beforeAdopt = async (): Promise<void> => {
    entered.resolve(undefined);
    await hold.promise;
  };
  const adopting = lease(f.service, f, shared());
  await entered.promise;
  let claimed: string | undefined;
  let removed: number;
  try {
    claimed = claimOther(f, claimable.leaseId);
    ({ removed } = await collect(f));
  } finally {
    hold.resolve(undefined);
  }
  const grant = await adopting;
  expect(claimed).toBe(claimable.leaseId);
  expect(removed).toBeGreaterThanOrEqual(1);
  expect(f.controls.workspaces.has(reapable.leaseId)).toBe(false);
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(leaseRow(f.path, grant.leaseId)).toMatchObject({ workspaceOwned: 1 });
});
