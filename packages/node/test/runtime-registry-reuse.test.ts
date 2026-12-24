import type { AcquireRequest } from "@cell/contract";
import type { WorkspaceRevalidation, WorkspaceStorageBudget } from "@cell/executor";

import { WorkspaceAdoptionPreChange } from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type {
  WorkspaceAdoptVerdict,
  WorkspaceReuseStorageGate,
} from "../src/node-service/workspace-adopt.js";

import { LeaseStore } from "../src/lease-store.js";
import { acquireInput } from "./control-fixtures.js";
import { lease, ready, run } from "./node-service-fixture.js";
import {
  collect,
  leaseRow,
  manifest,
  policy,
  release,
  reuseService,
  shared,
  stash,
  workspaceRow,
} from "./reuse-fixture.js";

// Kills: adopting without a same-device rename, binding the stored manifest, or skipping the ready commit.
test("a clean donor tree is renamed to the new lease and committed ready", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  let seen: unknown;
  f.controls.revalidate = (request): Promise<WorkspaceRevalidation> => {
    seen = request.manifest;
    return Promise.resolve({ verdict: "clean", manifest });
  };
  const grant = await lease(f.service, f, shared());
  // The donor never committed a ready manifest, so no hint is offered; only the disk-recomputed manifest binds.
  expect(seen).toBeUndefined();
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(false);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.controls.roots).toEqual([`/workspace/${donor.leaseId}`, `/workspace/${grant.leaseId}`]);
  expect(workspaceRow(f.path, grant.leaseId)).toMatchObject({
    manifest: JSON.stringify(manifest),
    ready: 1,
  });
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "adopted",
      verdict: "clean",
    },
  ]);
});

// Kills: adopting a reused tree without naming the slot the new lease was admitted to,
// which would leave a renaming backend placing the tree outside any quota binding, or
// dropping the class limits an in-place backend must budget-check the donor's slot against.
test("adoption names the admitted lease's slot and carries the lease's limits", async () => {
  await using f = await reuseService("on", (deps) => {
    let next = 0;
    return {
      admission: {
        ...deps.admission,
        poolTotals: { ...deps.admission.poolTotals, slots: 2 },
        selectSlot: (): string => `slot-${String(next++)}`,
      },
    };
  });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  // The donor held the first slot; the grant was admitted to the second, and the call
  // must name that slot and carry the lease's limits: a renaming backend places the
  // tree there, an in-place one budget-checks the donor's slot against them.
  expect(leaseRow(f.path, donor.leaseId)["slot"]).toBe("slot-0");
  expect(leaseRow(f.path, grant.leaseId)["slot"]).toBe("slot-1");
  expect(f.controls.adoptSlots).toEqual(["slot-1"]);
  expect(f.controls.adoptLimits[0]).toBeDefined();
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
});

// Kills: committing a drift tree as ready, or forgetting to keep the row unready for sync.
test("a drift donor is adopted unready until the first sync commit", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "drift", manifest });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(workspaceRow(f.path, grant.leaseId)).toMatchObject({ ready: 0 });
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "adopted",
      verdict: "drift",
    },
  ]);
});

// Kills: binding a tainted tree, quarantining to a mounted path, or failing the new lease on rejection.
test("a tainted donor is quarantined and the new lease still starts fresh", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "tainted", reason: "protected-component", path: "node_modules" });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.quarantined.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(false);
  // The slot only ever mounted the fresh tree, never the donor's or the quarantine path.
  expect(f.controls.roots).toEqual([`/workspace/${donor.leaseId}`, `/workspace/${grant.leaseId}`]);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: ".quarantine", tainted: 1 });
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "rejected:protected-component",
      verdict: "tainted:protected-component",
    },
  ]);
});

// Kills: trusting an unproven or uninspectable tree instead of quarantining it.
test.each<[string, () => Promise<WorkspaceRevalidation>]>([
  [
    "an unproven verdict",
    (): Promise<WorkspaceRevalidation> =>
      Promise.resolve({ verdict: "unproven", reason: "inspector-failed" }),
  ],
  [
    "a throwing inspector",
    (): Promise<WorkspaceRevalidation> => Promise.reject(new Error("helper died")),
  ],
])("%s donor is quarantined and the new lease starts fresh", async (_name, revalidate) => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = revalidate;
  const grant = await lease(f.service, f, shared());
  expect(f.controls.quarantined.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "rejected:inspector-failed",
      verdict: "unproven:inspector-failed",
    },
  ]);
});

// Kills: claiming a donor on workspaceKey alone without client and kind matching.
test.each<[string, AcquireRequest, string | undefined]>([
  ["a grant without repoKey", acquireInput, undefined],
  ["a different client", shared({ client: "other" }), undefined],
  ["a different kind", shared(), "other"],
])("fresh provisioning for %s reports no-donor", async (_name, input, donorKind) => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  if (donorKind !== undefined) {
    using db = new Database(f.path);
    db.run("UPDATE leases SET kind = ? WHERE id = ?", [donorKind, donor.leaseId]);
  }
  let validated = false;
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> => {
    validated = true;
    return Promise.resolve({ verdict: "clean", manifest });
  };
  const grant = await lease(f.service, f, { ...input, client: input.client });
  expect(validated).toBe(false);
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    { kind: "workspace-adopt", leaseId: grant.leaseId, outcome: "skipped:no-donor" },
  ]);
});

// Kills: blocking the new lease on a quarantine failure, or leaving the donor outside GC eligibility.
test("a failed quarantine releases the donor tainted for ordinary GC", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "tainted", reason: "protected-component", path: ".git" });
  f.controls.quarantineError = new Error("remove wedged");
  const grant = await lease(f.service, f, shared());
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.quarantined.has(donor.leaseId)).toBe(false);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, tainted: 1 });
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "rejected:protected-component",
      verdict: "tainted:protected-component",
    },
  ]);
  expect(await collect(f)).toEqual({ removed: 1, bytes: stash.bytes, inodes: stash.inodes });
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(false);
});

// Kills: copying the tree on EXDEV, skipping the fresh mkdir, or ending ownership unset.
test("an EXDEV adopt falls back to a fresh mkdir with ownership fenced around it", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  f.controls.adoptError = Object.assign(new Error("cross-device link"), { code: "EXDEV" });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  // Exactly one mkdir, for the new id: the donor tree is never copied.
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(f.controls.roots).toEqual([`/workspace/${donor.leaseId}`, `/workspace/${grant.leaseId}`]);
  expect(leaseRow(f.path, grant.leaseId)).toMatchObject({ workspaceOwned: 1 });
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, tainted: 1 });
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "fallback-fresh",
      verdict: "clean",
    },
  ]);
});

// Kills: an in-place adoption refusal that taints a donor whose tree, binding and slot
// the refusal provably never touched, or that strands the donor's claim pointing at the
// new lease.
test("a pre-change adoption refusal releases the donor untainted and provisions fresh", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  f.controls.adoptError = new WorkspaceAdoptionPreChange(
    "workspace slot quota does not match the lease disk budget",
  );
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  // The refusal changed nothing: the donor keeps its tree, its claim is released
  // untainted, and the grant provisions fresh beside it.
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, tainted: null });
  expect(leaseRow(f.path, grant.leaseId)).toMatchObject({ workspaceOwned: 1 });
  expect(f.events.at(-1)).toMatchObject({
    leaseId: grant.leaseId,
    donorId: donor.leaseId,
    outcome: "fallback-fresh",
  });
});

// Kills: orphaning the renamed tree when the lease dies between rename and ownership.
test("a crash between rename and commit leaves an orphan the GC reaps at the new id", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  {
    using db = new Database(f.path);
    // The claim committed and the rename landed; the ownership marker never did.
    db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = ?", [grant.leaseId]);
  }
  await release(f, grant.leaseId);
  expect(await collect(f)).toEqual({ removed: 1, bytes: stash.bytes, inodes: stash.inodes });
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(false);
  {
    const store = new LeaseStore(f.path, () => f.base.state.now);
    try {
      const reuse = store.workspaceReuse(policy);
      const row = leaseRow(f.path, donor.leaseId);
      const placement = { flavour: String(row["flavour"]), classId: String(row["class"]) };
      expect(
        reuse.claimForReuse("client", "check", grant.workspaceKey, "next", placement),
      ).toBeUndefined();
    } finally {
      store.close();
    }
  }
  expect(f.events.at(1)).toMatchObject({ outcome: "adopted" });
  const third = await lease(f.service, f, shared());
  expect(f.events.at(-1)).toMatchObject({ leaseId: third.leaseId, outcome: "skipped:no-donor" });
});

// Kills: binding a tree whose readiness fence moved during revalidation (TOCTOU).
test("a moved commit fence quarantines the adopted tree and serves fresh", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (request): Promise<WorkspaceRevalidation> => {
    using db = new Database(f.path);
    // A concurrent mutation bumps the generation after the fence was taken.
    db.run("UPDATE workspaces SET generation = generation + 1 WHERE leaseId <> ?", [
      request.leaseId,
    ]);
    return Promise.resolve({ verdict: "clean", manifest });
  };
  const grant = await lease(f.service, f, shared());
  // The adopted tree went to quarantine before the fresh mkdir took the name.
  expect(f.controls.quarantined.has(grant.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: grant.leaseId });
  expect(leaseRow(f.path, grant.leaseId)).toMatchObject({
    movedTo: ".quarantine",
    tainted: 1,
    workspaceOwned: 1,
  });
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "rejected:fence",
      verdict: "clean",
    },
  ]);
});

// Kills: adopting a donor larger than the lease's remaining workspace budget.
test("a donor over the remaining storage budget is skipped before revalidation", async () => {
  await using f = await reuseService("on", {
    runtimeOptions: () => ({
      workspaceStorageRemaining: (): WorkspaceStorageBudget => ({
        bytes: stash.bytes - 1,
        entries: stash.inodes,
      }),
    }),
  });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  let validated = false;
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> => {
    validated = true;
    return Promise.resolve({ verdict: "clean", manifest });
  };
  const grant = await lease(f.service, f, shared());
  expect(validated).toBe(false);
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({
    movedTo: null,
    adoptedAtS: null,
    tainted: null,
  });
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "skipped:over-quota",
    },
  ]);
});

// Kills: double-charging the adopted bytes against the workspace budget.
test("a donor within the remaining budget is adopted once", async () => {
  const measured: string[] = [];
  await using f = await reuseService("on", {
    runtimeOptions: () => ({
      workspaceStorageRemaining: (): WorkspaceStorageBudget => ({
        bytes: stash.bytes,
        entries: stash.inodes,
      }),
    }),
  });
  const donor = await lease(f.service, f, shared());
  f.controls.onMeasure = (id): Promise<undefined> => {
    measured.push(id);
    return Promise.resolve(undefined);
  };
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(measured).toEqual([donor.leaseId]);
  expect(f.events.at(-1)).toMatchObject({ outcome: "adopted" });
});

// Kills: adopting across a storage-isolation boundary that requires enforcement.
test("unenforced storage isolation skips reuse before any claim is written", async () => {
  await using f = await reuseService("on", {
    workspaceReuseStorage: (): ReturnType<WorkspaceReuseStorageGate> => ({
      required: true,
      limit: "unenforced",
    }),
  });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, adoptedAtS: null });
  expect(f.events).toEqual([
    {
      kind: "workspace-adopt",
      leaseId: donor.leaseId,
      outcome: "skipped:storage-isolation",
    },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      outcome: "skipped:storage-isolation",
    },
  ]);
});

// Kills: refusing reuse under enforced storage isolation, or adopting outside the root.
test("enforced storage isolation allows adoption at the new lease path", async () => {
  await using f = await reuseService("on", {
    workspaceReuseStorage: (): ReturnType<WorkspaceReuseStorageGate> => ({
      required: true,
      limit: "enforced",
    }),
  });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(f.controls.roots.at(-1)).toBe(`/workspace/${grant.leaseId}`);
  expect(f.events.at(-1)).toMatchObject({ outcome: "adopted" });
});

// Kills: carrying the donor's exec identity or environment into the adopted runtime.
test("the adopted runtime knows nothing of the donor's exec state", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await ready(f.service, donor);
  const reply = await run(f.service, donor, "donor-exec");
  expect(reply.sshExit).toBe(7);
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  const adopted = await run(f.service, grant, "new-exec");
  expect(adopted.sshExit).toBe(7);
  // The adopted tree mounts only at the new lease's own root.
  expect(f.controls.roots.at(-1)).toBe(`/workspace/${grant.leaseId}`);
});

// Kills: renaming or quarantining in revalidate-only mode, or losing the verdict.
test.each<[string, WorkspaceRevalidation, { movedTo: null; tainted: number | null }]>([
  ["clean", { verdict: "clean", manifest }, { movedTo: null, tainted: null }],
  [
    "tainted",
    { verdict: "tainted", reason: "protected-component", path: ".git" },
    { movedTo: null, tainted: 1 },
  ],
])("revalidate-only records a %s verdict and serves fresh", async (_name, verdict, row) => {
  await using f = await reuseService("revalidate-only");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> => Promise.resolve(verdict);
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.quarantined.size).toBe(0);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject(row);
  const label: WorkspaceAdoptVerdict =
    verdict.verdict === "tainted"
      ? `tainted:${verdict.reason}`
      : verdict.verdict === "unproven"
        ? `unproven:${verdict.reason}`
        : verdict.verdict;
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    {
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      donorId: donor.leaseId,
      outcome: "skipped:revalidate-only",
      verdict: label,
    },
  ]);
});

// Kills: consulting the reuse store or emitting events when reuse is off.
test("off mode never claims, revalidates or emits", async () => {
  await using f = await reuseService("off");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> => {
    throw new Error("revalidate must not run");
  };
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null, adoptedAtS: null });
  expect(f.events).toEqual([]);
});

// Kills: revalidating a donor whose unit is still being cleaned up.
test("a donor with cleanup pending is never claimed or revalidated", async () => {
  await using f = await reuseService("on", (deps) => {
    let slot = 0;
    return {
      admission: {
        ...deps.admission,
        poolTotals: { ...deps.admission.poolTotals, slots: 2 },
        selectSlot: (): string => `slot-${String(slot++)}`,
      },
    };
  });
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  {
    using db = new Database(f.path);
    // The donor's unit is still being cleaned up: it must not be claimed.
    db.run("UPDATE leases SET cleanupPending = 1 WHERE id = ?", [donor.leaseId]);
  }
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ cleanupPending: 1 });
  let validated = false;
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> => {
    validated = true;
    return Promise.resolve({ verdict: "clean", manifest });
  };
  const grant = await lease(f.service, f, shared());
  expect(validated).toBe(false);
  expect(f.controls.adoptions).toEqual([]);
  expect(f.events).toEqual([
    { kind: "workspace-adopt", leaseId: donor.leaseId, outcome: "skipped:no-donor" },
    { kind: "workspace-adopt", leaseId: grant.leaseId, outcome: "skipped:no-donor" },
  ]);
});

// Kills: spending a separate stage sweep on acquire after an adoption whose backend rename
// already swept the donor's stage key, or sweeping the adopter's own stage key.
test("adoption leaves the donor's stage key to the backend adoption and sweeps none", async () => {
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(f.controls.sweeps).toEqual([]);
  expect(f.events.at(-1)).toMatchObject({ outcome: "adopted" });
});

// Kills: walking the donor tree for a size no storage budget can reject, a separate helper
// launch on every adoption the revalidation walk already covers.
test("without a storage budget the donor is revalidated without a separate measurement", async () => {
  const measured: string[] = [];
  await using f = await reuseService("on");
  const donor = await lease(f.service, f, shared());
  f.controls.onMeasure = (id): Promise<undefined> => {
    measured.push(id);
    return Promise.resolve(undefined);
  };
  await release(f, donor.leaseId);
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
    Promise.resolve({ verdict: "clean", manifest });
  const grant = await lease(f.service, f, shared());
  expect(f.controls.adoptions).toEqual([[donor.leaseId, grant.leaseId]]);
  expect(measured).toEqual([]);
  expect(f.events.at(-1)).toMatchObject({ outcome: "adopted" });
});

// Kills: adopting a donor placed on another flavour or class, whose tree lives
// under another backend root and would be measured and recorded at the wrong one.
test.each(["class", "flavour"] as const)(
  "a donor on another %s is never adopted",
  async (column) => {
    await using f = await reuseService("on");
    const donor = await lease(f.service, f, shared());
    await release(f, donor.leaseId);
    {
      using db = new Database(f.path);
      db.run(`UPDATE leases SET ${column} = 'elsewhere' WHERE id = ?`, [donor.leaseId]);
    }
    f.controls.revalidate = (): Promise<WorkspaceRevalidation> =>
      Promise.resolve({ verdict: "clean", manifest });
    const grant = await lease(f.service, f, shared());
    expect(f.controls.adoptions).toEqual([]);
    expect(f.events.at(-1)).toEqual({
      kind: "workspace-adopt",
      leaseId: grant.leaseId,
      outcome: "skipped:no-donor",
    });
    expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null });
  },
);
