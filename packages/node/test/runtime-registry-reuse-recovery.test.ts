import type {
  IsolationBackend,
  WorkspaceRevalidation,
  WorkspaceStorageBudget,
} from "@cell/executor";

import { revalidateWorkspaceTree, WorkPacer } from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { lease, ready, run } from "./node-service-fixture.js";
import {
  collect,
  type Fixture,
  leaseRow,
  manifest,
  release,
  reuseService,
  shared,
  stash,
  workspaceRow,
} from "./reuse-fixture.js";

const clean = (): Promise<WorkspaceRevalidation> => Promise.resolve({ verdict: "clean", manifest });
const tainted = (): Promise<WorkspaceRevalidation> =>
  Promise.resolve({ verdict: "tainted", reason: "protected-component", path: ".git" });

async function acquireFails(f: Fixture): Promise<string> {
  const result = await f.service.control.acquire(f.base.auth(shared(), { client: "client" }));
  expect(result.ok && result.data.ok).toBe(false);
  using db = new Database(f.path);
  const row = db.query("SELECT id FROM leases ORDER BY createdAtS DESC, rowid DESC LIMIT 1").get();
  return (row as { id: string }).id;
}

function gcState(path: string, id: string): unknown {
  using db = new Database(path);
  return db.query("SELECT state FROM workspace_gc WHERE leaseId = ?").get(id);
}

// Kills: binding a donor only when its manifest hint survives, since LeaseStore.end
// used to delete it and every real donor then revalidated unproven.
test("a synced donor is adopted clean through the real end and acquire path", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await ready(f.service, donor);
  await release(f, donor.leaseId);
  // The real verdict lattice over an empty disk tree; only the stored hint varies.
  f.controls.revalidate = async (request): Promise<WorkspaceRevalidation> =>
    await Promise.resolve(
      await revalidateWorkspaceTree(
        [],
        request.manifest,
        request.managedViews,
        () => false,
        new WorkPacer(() => undefined),
      ),
    );
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(f.events.at(-1)).toMatchObject({ outcome: "adopted", verdict: "clean" });
  expect(workspaceRow(f.path, grant.leaseId)).toMatchObject({ manifest: "[]", ready: 1 });
  // The spent hint is dropped once the rename landed.
  expect(workspaceRow(f.path, donor.leaseId)).toBeNull();
});

// Kills: dropping the hint when an exec made the workspace unready, which leaves every
// donor that ran a command unproven and quarantined, so no real lease is ever reused.
test("a donor that ran an exec after its sync is still adopted against its last commit", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await ready(f.service, donor);
  // The fixture child exits 7; any completed exec fences readiness off before it spawns.
  expect((await run(f.service, donor)).sshExit).toBe(7);
  expect(workspaceRow(f.path, donor.leaseId)).toMatchObject({ manifest: "[]", ready: 0 });
  await release(f, donor.leaseId);
  expect(workspaceRow(f.path, donor.leaseId)).toMatchObject({ manifest: "[]", ready: 0 });
  const seen: unknown[] = [];
  f.controls.revalidate = async (request): Promise<WorkspaceRevalidation> => {
    seen.push(request.manifest);
    return await Promise.resolve(
      await revalidateWorkspaceTree(
        [],
        request.manifest,
        request.managedViews,
        () => false,
        new WorkPacer(() => undefined),
      ),
    );
  };
  const grant = await lease(f.service, f, shared());
  expect(seen).toEqual([[]]);
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(f.events.at(-1)).toMatchObject({ outcome: "adopted", verdict: "clean" });
});

// Kills: a throw between the claim and the rename stranding the donor's movedTo.
test("a throwing budget probe after the claim releases it and serves fresh", async () => {
  await using f = await reuseService("on", {
    runtimeOptions: () => ({
      workspaceStorageRemaining: (): WorkspaceStorageBudget => {
        throw new Error("budget unavailable");
      },
    }),
  });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  // The probe is the adopter's: the uninspected donor is released untainted.
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, tainted: null });
  expect(f.events.at(-1)).toMatchObject({ donorId: donor.leaseId, outcome: "fallback-fresh" });
  // The released donor is ordinary GC's again.
  expect(await collect(f)).toEqual({ removed: 1, ...stash });
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(false);
});

// Kills: a telemetry observer throw escaping provisioning after the claim.
test("a throwing adoption observer never strands the claim", async () => {
  await using f = await reuseService("on", {
    onWorkspaceAdopt: (): void => {
      throw new Error("observer failed");
    },
  });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(workspaceRow(f.path, grant.leaseId)).toMatchObject({ ready: 1 });
});

// Kills: assuming nothing moved when the adopt helper fails after renameat, which
// leaked the tree at the new lease name and failed the fresh mkdir.
test("an adopt rename that landed before the helper failed is quarantined and reaped", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = clean;
  f.controls.adoptError = new Error("fsync failed");
  f.controls.renameLands = true;
  const grant = await lease(f.service, f, shared());
  expect(f.controls.quarantined.has(grant.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, grant.leaseId)).toMatchObject({
    movedTo: ".quarantine",
    tainted: 1,
    workspaceOwned: 1,
  });
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: grant.leaseId });
  expect(f.events.at(-1)).toMatchObject({ outcome: "fallback-fresh" });
  await release(f, grant.leaseId);
  // The quarantine pass reaps both the suspect tree and the fresh remainder,
  // each credited once as its own tree.
  expect(await collect(f)).toEqual({
    removed: 2,
    bytes: 2 * stash.bytes,
    inodes: 2 * stash.inodes,
  });
  expect(f.controls.workspaces.size).toBe(0);
  expect(f.controls.quarantined.size).toBe(0);
  // The donor claim gets a terminal receipt instead of lingering.
  expect(gcState(f.path, donor.leaseId)).toEqual({ state: "absent" });
});

// Kills: leaving a suspect donor untainted or keeping its manifest hint when
// the process can crash during quarantine.
test("a suspect verdict is durable before the quarantine helper runs", async () => {
  const beforeQuarantine: unknown[] = [];
  const probe: { path?: string } = {};
  await using f = await reuseService("on", (deps) => ({
    resolveBackend: (flavour, classId): IsolationBackend | undefined => {
      const backend = deps.resolveBackend(flavour, classId);
      if (backend === undefined) return undefined;
      return {
        ...backend,
        async quarantineWorkspaceTree(id: string): Promise<void> {
          if (probe.path !== undefined) {
            const { movedTo, tainted: verdict } = leaseRow(probe.path, id);
            beforeQuarantine.push({
              id,
              movedTo,
              tainted: verdict,
              workspace: workspaceRow(probe.path, id),
            });
          }
          await backend.quarantineWorkspaceTree?.(id);
        },
      };
    },
  }));
  probe.path = f.path;
  const donor = await lease(f.service, f, shared());
  await ready(f.service, donor);
  await release(f, donor.leaseId);
  expect(workspaceRow(f.path, donor.leaseId)).toMatchObject({ ready: 1 });
  f.controls.revalidate = tainted;
  const adopter = await lease(f.service, f, shared());
  expect(beforeQuarantine).toEqual([
    { id: donor.leaseId, movedTo: adopter.leaseId, tainted: 1, workspace: null },
  ]);
});

// Kills: releasing the donor to ordinary GC when its quarantine rename landed,
// which left the tree in .quarantine with no row pointing at it.
test("a quarantine rename that landed before the helper failed stays quarantined", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = tainted;
  f.controls.quarantineError = new Error("fsync failed");
  f.controls.renameLands = true;
  const grant = await lease(f.service, f, shared());
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.controls.quarantined.has(donor.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(await collect(f)).toEqual({ removed: 1, ...stash });
  expect(f.controls.quarantined.size).toBe(0);
});

// Kills: an adopted tree whose fence and quarantine both failed staying donatable.
test("a fence failure whose quarantine also fails taints the adopter for GC", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (request): Promise<WorkspaceRevalidation> => {
    using db = new Database(f.path);
    db.run("UPDATE workspaces SET generation = generation + 1 WHERE leaseId <> ?", [
      request.leaseId,
    ]);
    return clean();
  };
  f.controls.quarantineError = new Error("rename refused");
  // The adopted tree still holds the lease name, so the fresh mkdir and the acquire fail.
  const adopter = await acquireFails(f);
  expect(f.controls.adoptions).toEqual([[donor.leaseId, adopter]]);
  expect(leaseRow(f.path, adopter)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(leaseRow(f.path, adopter)["state"]).not.toBe("active");
  {
    using db = new Database(f.path);
    db.run("UPDATE leases SET cleanupPending = 0 WHERE id = ?", [adopter]);
  }
  expect(await collect(f)).toEqual({ removed: 1, ...stash });
  expect(f.controls.workspaces.has(adopter)).toBe(false);
  // Neither row can donate again.
  const third = await lease(f.service, f, shared());
  expect(f.events.at(-1)).toMatchObject({ leaseId: third.leaseId, outcome: "skipped:no-donor" });
});
