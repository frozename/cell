import type { InspectedEntry, WorkspaceRevalidation } from "@cell/executor";

import { SyncPlanResponseSchema } from "@cell/contract";
import { expect, test } from "bun:test";

import { exchange, lease } from "./node-service-fixture.js";
import { manifest, release, reuseService, shared, workspaceRow } from "./reuse-fixture.js";

const digest = "0".repeat(64);
const onDisk: InspectedEntry[] = [
  { path: "src", type: "directory", mtimeNs: 0n, mode: 0o755 },
  // A sticky bit the manifest cannot represent: the inspection reports it stale.
  { path: "sticky", type: "file", size: 4, mtimeNs: 0n, mode: 0o1640, sha256: digest },
];

async function firstSync(
  f: Awaited<ReturnType<typeof reuseService>>,
  grant: Awaited<ReturnType<typeof lease>>,
): Promise<readonly string[]> {
  const planned = await exchange(f.service, grant, "sync-plan", { manifest: [] });
  expect(planned).toMatchObject({ sshExit: 0, stderr: "" });
  const { planId, remove } = SyncPlanResponseSchema.parse(JSON.parse(planned.stdout.toString()));
  const applied = await exchange(
    f.service,
    grant,
    "sync-apply",
    { planId, bytes: 1024 },
    new Uint8Array(1024),
  );
  expect(applied).toMatchObject({ sshExit: 0, stderr: "" });
  return remove;
}

// Kills: binding a drift donor's recomputed manifest without its stale paths,
// so the adopter's snapshot never mentions them and no sync ever removes them.
test("stale paths of an adopted drift donor are removed by the first sync", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "drift", manifest, stale: ["sticky"] });
  f.controls.inspected = onDisk;
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(workspaceRow(f.path, grant.leaseId)).toMatchObject({ ready: 0 });
  const remove = await firstSync(f, grant);
  expect(remove).toContain("sticky");
  expect(f.controls.entryRemovals.flat()).toContain("sticky");
});

// Kills: forcing a full inspection for a drift donor that has nothing stale.
test("a drift donor without stale paths keeps its recomputed snapshot", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "drift", manifest });
  // Were the snapshot dropped, this inspection would put "sticky" in the plan.
  f.controls.inspected = onDisk;
  const grant = await lease(f.service, f, shared());
  expect(await firstSync(f, grant)).toEqual(["src"]);
});
