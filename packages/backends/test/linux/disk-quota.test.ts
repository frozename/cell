import type { Resources } from "@cell/contract";
import type { ArchiveEntry, ExecOptions, IsolationUnit } from "@cell/executor";

import { runStructuredExec, SyncQuota } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  podmanCreateArgv,
  sandboxTmpfsVolumes,
  type SlotProjectAttrs,
  type SlotProjectQuota,
  type StorageProber,
  tmpfsVolumeCreateArgv,
} from "#linux-backend";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

const base = { container: "cell-fixture", image, workspace: "/state/workspace" };

function file(path: string, contents = "abc"): ArchiveEntry {
  const data = new TextEncoder().encode(contents);
  return {
    path,
    data,
    size: data.length,
    mode: 0o640,
    sparse: false,
    type: "file",
    mtime: "10.1239",
  };
}

/** A prober reporting one slot's quota; the storage-isolation axes stay on one filesystem. */
function slotProber(quota: SlotProjectQuota | undefined): StorageProber {
  return {
    device: (): Promise<bigint> => Promise.resolve(1n),
    projectQuotaActive: (): Promise<boolean> => Promise.resolve(true),
    // The fake simulates a correctly provisioned slot: its directory carries the project the
    // pool persists for it, with the inherit flag set.
    slotProjectAttrs: (_directory, project): Promise<SlotProjectAttrs> =>
      Promise.resolve({ projectId: project, projectInherit: true }),
    slotQuota: (): Promise<SlotProjectQuota | undefined> => Promise.resolve(quota),
  };
}

/** The o= options each tmpfs volume of a unit with these limits hands to mount(8). */
function tmpfsOptions(unitLimits: Resources): string[] {
  return sandboxTmpfsVolumes(base.container, unitLimits).map(
    (volume) => tmpfsVolumeCreateArgv(volume).at(-2) ?? "",
  );
}

// Kills: always appending size= or nr_inodes=, so an omitted diskGiB or inodes would change the
// default mounts, or emitting the tmpfs mounts through --tmpfs or --mount type=tmpfs, whose
// Podman 4.9 option allowlist has no inode option.
test("mount arguments keep the default tmpfs mounts when no disk limit is set", () => {
  const argv = podmanCreateArgv({ ...base, limits });
  expect(argv).not.toContain("--tmpfs");
  expect(argv).toContain("--read-only-tmpfs=false");
  expect(argv.filter((arg) => arg === "--mount")).toHaveLength(2);
  expect(argv).toContain(
    "type=volume,source=cell-fixture-tmp,destination=/tmp,rw,noexec,nosuid,nodev,U=true",
  );
  expect(argv).toContain(
    "type=volume,source=cell-fixture-home,destination=/home/sandbox,rw,noexec,nosuid,nodev,U=true",
  );
  expect(tmpfsOptions(limits)).toEqual([
    "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev",
    "o=uid=0,gid=0,mode=0700,noexec,nosuid,nodev",
  ]);
  const [tmp] = sandboxTmpfsVolumes(base.container, limits);
  if (tmp === undefined) throw new Error("no /tmp volume");
  expect(tmpfsVolumeCreateArgv(tmp)).toEqual([
    "volume",
    "create",
    "--driver",
    "local",
    "--opt",
    "type=tmpfs",
    "--opt",
    "device=tmpfs",
    "--opt",
    "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev",
    "cell-fixture-tmp",
  ]);
});

// Kills: bounding only one tmpfs mount, giving both mounts the whole budget, rounding the byte
// count wrongly, passing an unaligned split the kernel would round up anyway, or dropping the
// limit.
test("mount arguments split the disk budget across the tmpfs mounts when diskGiB is set", () => {
  const small = tmpfsOptions({ ...limits, diskGiB: 0.001 });
  expect(small).toEqual([
    "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,size=589824",
    "o=uid=0,gid=0,mode=0700,noexec,nosuid,nodev,size=589824",
  ]);
  for (const option of small) {
    const size = /,size=(\d+)/.exec(option)?.[1];
    if (size !== undefined) expect(Number(size) % 65_536).toBe(0);
  }
  expect(tmpfsOptions({ ...limits, diskGiB: 2 })).toEqual([
    "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,size=1073741824",
    "o=uid=0,gid=0,mode=0700,noexec,nosuid,nodev,size=1073741824",
  ]);
});

// Kills: dropping the inode limit, bounding only one tmpfs mount with it, or splitting the odd
// count into equal halves.
test("mount arguments split the inode budget across the tmpfs mounts when inodes is set", () => {
  expect(tmpfsOptions({ ...limits, inodes: 4097 })).toEqual([
    "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,nr_inodes=2048",
    "o=uid=0,gid=0,mode=0700,noexec,nosuid,nodev,nr_inodes=2049",
  ]);
  const argv = podmanCreateArgv({ ...base, limits: { ...limits, inodes: 4097 } });
  expect(argv.join("\n")).not.toContain("nr_inodes");
});

// Kills: emitting nr_inodes=0 for a one-inode budget, which the kernel reads as no inode cap at
// all, instead of refusing the unit.
test("mount arguments refuse an inode budget that leaves a tmpfs mount without a cap", () => {
  expect(() => tmpfsOptions({ ...limits, inodes: 1 })).toThrow("invalid tmpfs inode limit");
  expect(() => podmanCreateArgv({ ...base, limits: { ...limits, inodes: 1 } })).toThrow(
    "invalid tmpfs inode limit",
  );
  expect(tmpfsOptions({ ...limits, inodes: 2 })[0]).toBe(
    "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,nr_inodes=1",
  );
});

// Kills: emitting size=0, which tmpfs reads as no size limit at all, instead of refusing the
// unit.
test("mount arguments refuse a tmpfs size of zero", () => {
  const volume = { name: "cell-fixture-tmp", destination: "/tmp", mode: "1777" };
  for (const bytes of [0, -1, 0.5]) {
    expect(() => tmpfsVolumeCreateArgv({ ...volume, bytes })).toThrow("invalid tmpfs size limit");
  }
  for (const inodes of [0, -1, 0.5]) {
    expect(() => tmpfsVolumeCreateArgv({ ...volume, inodes })).toThrow("invalid tmpfs inode limit");
  }
});

// Kills: losing one budget when both are set, or emitting the options in an order Podman rejects.
test("mount arguments carry the split disk and inode budgets together", () => {
  expect(tmpfsOptions({ ...limits, diskGiB: 0.001, inodes: 4097 })).toEqual([
    "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,size=589824,nr_inodes=2048",
    "o=uid=0,gid=0,mode=0700,noexec,nosuid,nodev,size=589824,nr_inodes=2049",
  ]);
});

// Kills: accepting a diskGiB whose byte count is not a safe integer and would corrupt the argv.
test("mount arguments reject a disk limit outside the safe byte range", () => {
  for (const diskGiB of [1e15, 8388608]) {
    expect(() => podmanCreateArgv({ ...base, limits: { ...limits, diskGiB } })).toThrow();
  }
});

async function quotaLease(
  leaseId: string,
  leaseLimits: Resources,
  workspaceStorageRemaining?: () => { bytes: number; entries: number },
): Promise<{
  root: string;
  workspace: string;
  argvLog: string;
  unit: IsolationUnit;
  applier: NonNullable<IsolationUnit["workspaceApplier"]>;
}> {
  const state = await harness({ workspaceSync: true });
  const parent = join(state.root, "workspaces");
  const workspace = join(parent, leaseId);
  try {
    await mkdir(workspace);
    const unit = await state.backend.createLease({
      leaseId,
      kind: "terminal",
      limits: leaseLimits,
      workspaceRoot: workspace,
      ...(workspaceStorageRemaining === undefined ? {} : { workspaceStorageRemaining }),
    });
    if (unit.workspaceApplier === undefined)
      throw new Error("Linux lease has no workspace applier");
    return {
      root: state.root,
      workspace,
      argvLog: state.argvLog,
      unit,
      applier: unit.workspaceApplier,
    };
  } catch (error) {
    await cleanup(state.root);
    throw error;
  }
}

// Kills: deriving the byte budget from the node counter only and ignoring the lease disk limit.
test("workspace sync refuses a batch beyond the per-lease disk budget", async () => {
  const state = await quotaLease("disk-bytes", { ...limits, diskGiB: 0.000001 });
  try {
    const refused = await state.applier
      .installEntries([file("big", "x".repeat(2000))])
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SyncQuota);
    expect((refused as SyncQuota).code).toBe("quota");
    expect(await readdir(state.workspace)).toEqual([]);
    // The read-only measurement runs, but the mutating apply helper is never started.
    const argvLog = await Bun.file(state.argvLog).text();
    expect(argvLog).toContain("\nmeasure-tree\n");
    expect(argvLog).not.toContain("\napply\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: counting entries only against the node counter and ignoring the lease inode limit.
test("workspace sync refuses a batch beyond the per-lease inode budget", async () => {
  // Two inodes is the smallest budget that leaves each tmpfs mount a non-zero nr_inodes cap.
  const state = await quotaLease("disk-inodes", { ...limits, inodes: 2 });
  try {
    const refused = await state.applier
      .installEntries([file("one"), file("two"), file("three")])
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SyncQuota);
    expect(await readdir(state.workspace)).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: taking the larger of the two budgets instead of the stricter one.
test("workspace sync takes the stricter of the node budget and the lease disk budget", async () => {
  const state = await quotaLease("disk-stricter", { ...limits, diskGiB: 1 }, () => ({
    bytes: 10,
    entries: 100,
  }));
  try {
    const refused = await state.applier
      .installEntries([file("big", "x".repeat(100))])
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SyncQuota);
    expect(await readdir(state.workspace)).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: refusing every batch once a disk budget is set, even well inside it.
test("workspace sync accepts a batch inside the per-lease disk budget", async () => {
  const state = await quotaLease("disk-within", { ...limits, diskGiB: 1 });
  try {
    await state.applier.installEntries([file("ok", "inside")]);
    expect(await readdir(state.workspace)).toContain("ok");
  } finally {
    await cleanup(state.root);
  }
});

async function execLease(
  unit: IsolationUnit,
): Promise<Awaited<ReturnType<typeof runStructuredExec>>> {
  const options: ExecOptions = {
    unit,
    kind: "terminal",
    limits,
    args: {
      execId: "disk-invocation",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: 1,
      outputMaxBytes: 16,
    },
    allowedEnv: new Set(),
    isCredentialValue: () => false,
    signal: new AbortController().signal,
    stdout: (): void => undefined,
    stderr: (): void => undefined,
  };
  return await runStructuredExec(options);
}

// Kills: reporting a workload stopped by the workspace quota as an ordinary exit or as unavailable.
test("a workload that writes past the per-lease disk budget is reported as quota", async () => {
  const state = await quotaLease("disk-workload", { ...limits, diskGiB: 0.000001 });
  try {
    // Stands in for a workload write the project quota let through up to the limit.
    await writeFile(join(state.workspace, "grown"), "x".repeat(4096));
    const result = await execLease(state.unit);
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.error.code).toBe("quota");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: reporting every invocation of a budgeted lease as a quota breach.
test("a workload inside the per-lease disk budget keeps its exit code", async () => {
  const state = await quotaLease("disk-workload-within", { ...limits, diskGiB: 1 });
  try {
    await writeFile(join(state.workspace, "grown"), "inside");
    const result = await execLease(state.unit);
    expect(result.ok).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lease admitted under a slot quota that stops its writes below the promised budget.
test("createLease refuses a slot quota below the lease disk budget", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024, hardInodes: 10 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    expect(
      await rejectionReason(
        state.backend.createLease({
          leaseId: "lease-a",
          kind: "terminal",
          limits: { ...limits, diskGiB: 1 },
          workspaceRoot: workspace,
        }),
      ),
    ).toContain("slot quota does not match the lease disk budget");
  } finally {
    await cleanup(state.root);
  }
});

/** A one-slot pool with the given quota reported, and a lease workspace bound to its only slot. */
async function slotQuotaLease(
  quota: SlotProjectQuota | undefined,
): Promise<{ state: Awaited<ReturnType<typeof harness>>; workspace: string }> {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: { storageProber: slotProber(quota) },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    return { state, workspace: await state.backend.createWorkspace("lease-a", "slot-0") };
  } catch (error) {
    await cleanup(state.root);
    throw error;
  }
}

// Kills: a zero hard limit — xfs_quota and setquota spell "no limit" as 0 — admitted as a budget
// of zero by an injected prober reporting the raw numbers.
test("createLease refuses a slot quota whose hard limit is zero", async () => {
  const { state, workspace } = await slotQuotaLease({
    hardBytes: 0,
    hardInodes: 0,
  });
  try {
    expect(
      await rejectionReason(
        state.backend.createLease({
          leaseId: "lease-a",
          kind: "terminal",
          limits: { ...limits, diskGiB: 1, inodes: 4096 },
          workspaceRoot: workspace,
        }),
      ),
    ).toContain("slot quota does not match the lease disk budget");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lease refused under a slot quota that enforces exactly its disk budget on both axes.
test("createLease accepts a slot quota equal to the lease disk budget", async () => {
  const { state, workspace } = await slotQuotaLease({
    hardBytes: 1024 ** 3,
    hardInodes: 4096,
  });
  try {
    const created = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits: { ...limits, diskGiB: 1, inodes: 4096 },
      workspaceRoot: workspace,
    });
    expect(created).toBeDefined();
    await created.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lease admitted under a slot quota above its disk budget, which would let the workload
// past what the class allows.
test("createLease refuses a slot quota above the lease disk budget", async () => {
  const { state, workspace } = await slotQuotaLease({
    hardBytes: 2 * 1024 ** 3,
    hardInodes: 4096,
  });
  try {
    expect(
      await rejectionReason(
        state.backend.createLease({
          leaseId: "lease-a",
          kind: "terminal",
          limits: { ...limits, diskGiB: 1 },
          workspaceRoot: workspace,
        }),
      ),
    ).toContain("slot quota does not match the lease disk budget");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the whole-block rounding of a statfs-derived limit refusing an otherwise equal budget.
test("createLease accepts a slot quota within one filesystem block of the budget", async () => {
  const { state, workspace } = await slotQuotaLease({
    hardBytes: 1024 ** 3 + 4096,
    hardInodes: 4096,
    blockBytes: 4096,
  });
  try {
    const created = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits: { ...limits, diskGiB: 1 },
      workspaceRoot: workspace,
    });
    expect(created).toBeDefined();
    await created.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot quota more than one filesystem block off the budget treated as equal.
test("createLease refuses a slot quota further than one filesystem block off the budget", async () => {
  const { state, workspace } = await slotQuotaLease({
    hardBytes: 1024 ** 3 + 8192,
    hardInodes: 4096,
    blockBytes: 4096,
  });
  try {
    expect(
      await rejectionReason(
        state.backend.createLease({
          leaseId: "lease-a",
          kind: "terminal",
          limits: { ...limits, diskGiB: 1 },
          workspaceRoot: workspace,
        }),
      ),
    ).toContain("slot quota does not match the lease disk budget");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lease admitted under a slot whose quota could not be read, which enforces nothing.
test("createLease refuses an unreadable slot quota", async () => {
  const { state, workspace } = await slotQuotaLease(undefined);
  try {
    expect(
      await rejectionReason(
        state.backend.createLease({
          leaseId: "lease-a",
          kind: "terminal",
          limits: { ...limits, diskGiB: 1 },
          workspaceRoot: workspace,
        }),
      ),
    ).toContain("slot quota does not match the lease disk budget");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lease admitted under a slot whose inode limit does not match the lease inode budget.
test("createLease refuses a slot quota whose inode limit does not match the budget", async () => {
  const { state, workspace } = await slotQuotaLease({
    hardBytes: 1024 ** 3,
    hardInodes: 4095,
  });
  try {
    expect(
      await rejectionReason(
        state.backend.createLease({
          leaseId: "lease-a",
          kind: "terminal",
          limits: { ...limits, inodes: 4096 },
          workspaceRoot: workspace,
        }),
      ),
    ).toContain("slot quota does not match the lease disk budget");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a unit created directly under a slot whose quota does not match the lease disk budget,
// and the binding and empty workspace the refusal leaves behind: the direct createUnit path has
// no owned GC row, so a leaked binding holds the slot from free() and workspaceExists forever.
test("createUnit refuses a slot quota that does not match the lease disk budget", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024, hardInodes: 10 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(
      await rejectionReason(
        state.backend.createUnit({
          leaseId: "unit-a",
          kind: "check",
          limits: { ...limits, diskGiB: 1 },
          image,
        }),
      ),
    ).toContain("workspace slot quota does not match the lease disk budget");
    // The refused unit releases what it created: no binding holds the slot, and the workspace
    // directory is gone, so the slot is free for the next lease.
    const bindings: unknown = JSON.parse(
      await readFile(join(state.root, "workspaces", ".cell-slots", "bindings.json"), "utf8"),
    );
    expect(bindings).toEqual({ bindings: {}, holds: {} });
    expect(await readdir(join(state.root, "workspaces", "slot-0"))).not.toContain("workspace");
    expect(await state.backend.measureWorkspaceTree("unit-a")).toBeUndefined();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a createUnit slot refusal that forgets the binding when the workspace removal failed.
// The tree is still there, and the binding is the only record of it: dropping it would strand
// the workspace and hold the slot with nothing able to free it.
test("createUnit keeps the binding when the refused unit's workspace removal failed", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    probeWorkspaceRemovalFailure: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024, hardInodes: 10 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(
      await rejectionReason(
        state.backend.createUnit({
          leaseId: "unit-a",
          kind: "check",
          limits: { ...limits, diskGiB: 1 },
          image,
        }),
      ),
    ).toContain("workspace slot quota does not match the lease disk budget");
    // The removal failed, so the binding stays with the tree it still leads to. A direct
    // createUnit lease has no GC row that would retry the removal: the binding now holds the
    // slot — free() and workspaceExists refuse it — until an operator clears it by hand.
    const bindings: unknown = JSON.parse(
      await readFile(join(state.root, "workspaces", ".cell-slots", "bindings.json"), "utf8"),
    );
    expect(bindings).toEqual({ bindings: { "unit-a": "slot-0" }, holds: {} });
    expect(await state.backend.measureWorkspaceTree("unit-a")).toBeDefined();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a refused createUnit that forgets a binding the call did not create. The binding
// belongs to the earlier call that made it, and it is the only record holding the slot: dropping
// it would let the next allocation hand the slot out while the earlier lease still owns it. The
// binding stays, and the slot stays refused to the next allocation even though the refused
// unit's workspace tree is gone.
test("createUnit keeps a binding it did not create when the refused unit's workspace is removed", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024, hardInodes: 10 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    // An earlier call made this binding; its workspace tree is gone, as a crash or an operator
    // would leave it, while the binding remains. The createUnit below must not forget it.
    await state.backend.createWorkspace("lease-a", "slot-0");
    await rm(join(state.root, "workspaces", "slot-0", "workspace"), { recursive: true });
    expect(
      await rejectionReason(
        state.backend.createUnit({
          leaseId: "lease-a",
          kind: "check",
          limits: { ...limits, diskGiB: 1 },
          image,
        }),
      ),
    ).toContain("workspace slot quota does not match the lease disk budget");
    const bindings: unknown = JSON.parse(
      await readFile(join(state.root, "workspaces", ".cell-slots", "bindings.json"), "utf8"),
    );
    expect(bindings).toEqual({ bindings: { "lease-a": "slot-0" }, holds: {} });
    // The refused unit released the workspace tree it created, but the binding holds the slot:
    // the next allocation in any free slot is refused until an operator clears the binding.
    expect(await rejectionReason(state.backend.createWorkspace("lease-b"))).toContain(
      "workspace slot pool is exhausted",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a kernel-enforced slot quota breach surfacing as the workload's own error text instead of
// the quota code, even though the lease carries no disk budget of its own.
test("a workload stopped by the slot's hard quota is reported as quota", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024 * 1024, hardInodes: 4096, blockBytes: 4096 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // Stands in for the kernel stopping the workload at the slot's hard quota: the harness
    // reports the tree walk as the workspace directory plus one file, together exactly the
    // slot's hard byte limit, so measured usage plateaus at the limit.
    await writeFile(join(state.root, "workspaces", "tree-stats"), "d 8:1 2 8\nf 8:2 1 2040\n");
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.error.code).toBe("quota");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a workload stopped at the slot's inode hard limit reported as anything but quota.
// The slot directory and the staging directory each hold one project inode the workspace tree
// walk never counts, so the kernel stops the workload at hardInodes - 2 workspace names.
test("a workload stopped at the slot's inode quota is reported as quota", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024 ** 3, hardInodes: 4096, blockBytes: 4096 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // Stands in for the kernel refusing new names at the inode hard limit: the project holds
    // the slot directory and the staging directory outside the tree, so the walk sees exactly
    // hardInodes - 2 names — the workspace directory plus 4093 files — when the workload is
    // stopped, and no more. One inode over, and the kernel would have refused a name already.
    const names = Array.from(
      { length: 4093 },
      (_unused, index) => `f 8:${String(index + 2)} 1 1`,
    ).join("\n");
    await writeFile(join(state.root, "workspaces", "tree-stats"), `d 8:1 2 8\n${names}\n`);
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.error.code).toBe("quota");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a byte-axis saturation on a filesystem that charges directory blocks to the project
// (ext4) reported as anything but quota. ext4's worst case keeps the measured workspace tree
// three filesystem blocks short of the hard limit when the kernel stops the write: the two
// directory blocks the slot's own directories charge to the project, plus the partial block the
// refused write left.
test("a workload stopped by the byte quota on a block-charged directory filesystem is reported as quota", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024 * 1024, hardInodes: 4096, blockBytes: 4096 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // Stands in for the kernel stopping the write at the byte hard limit: ext4's worst case
    // leaves the walk at hardBytes - 3 * blockBytes, one filesystem block below the saturation
    // window's floor, so the directory-overhead term is what carries the classification.
    await writeFile(join(state.root, "workspaces", "tree-stats"), "d 8:1 2 8\nf 8:2 1 2016\n");
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.error.code).toBe("quota");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the byte saturation window sized for ext4's per-page reservation only, so a workload
// stopped by XFS's all-or-nothing delalloc reservation — which can fail a write up to one write
// reservation short of the hard limit — reports its own error text instead of quota.
test("a workload stopped short of the limit by an XFS write reservation is reported as quota", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({
        hardBytes: 64 * 1024 * 1024,
        hardInodes: 4096,
        blockBytes: 4096,
        xfs: true,
      }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // Stands in for XFS refusing a whole buffered write whose delalloc reservation failed: the
    // write stops up to one write reservation short of the hard limit, here 1 MiB below it,
    // far outside the three-block window ext4's per-page reservation needs.
    await writeFile(join(state.root, "workspaces", "tree-stats"), "d 8:1 2 8\nf 8:2 1 129016\n");
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.error.code).toBe("quota");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the directory-overhead slack widened so far that an ordinary failure just beyond it is
// reported as quota.
test("an ordinary failure beyond the directory overhead is not reported as quota", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024 * 1024, hardInodes: 4096, blockBytes: 4096 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // The workload fails on its own with the tree 256 KiB below the hard limit: past the
    // saturation window's floor even with the directory overhead and the slot's one-eighth
    // reservation slack counted, so only a window widened past the documented bound would
    // classify this as quota.
    await writeFile(join(state.root, "workspaces", "tree-stats"), "d 8:1 2 8\nf 8:2 1 1528\n");
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(true);
    expect(result.ok ? result.result.rc : undefined).toBe(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a backend that reads any non-zero exit from a slot-backed lease as a quota breach, or
// that saturates every slot merely because it carries a project quota.
test("an ordinary workload failure is not reported as quota when the slot still has room", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024 ** 3, hardInodes: 4096, blockBytes: 4096 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // Stands in for the workload failing on its own, well inside the slot's quota.
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(true);
    expect(result.ok ? result.result.rc : undefined).toBe(1);
  } finally {
    await cleanup(state.root);
  }
});
