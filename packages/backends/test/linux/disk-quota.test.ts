import type { Resources } from "@cell/contract";
import type { ArchiveEntry, ExecOptions, IsolationUnit } from "@cell/executor";

import { runStructuredExec, SyncQuota } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { podmanCreateArgv } from "#linux-backend";

import { cleanup, harness, image, limits } from "./harness.js";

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

// Kills: always appending tmpfs-size, so an omitted diskGiB would change the default mounts.
test("mount arguments keep the default tmpfs mounts when no disk limit is set", () => {
  const argv = podmanCreateArgv({ ...base, limits });
  expect(argv).toContain("type=tmpfs,dst=/tmp,tmpfs-mode=1777,U=true,noexec,nosuid,nodev");
  expect(argv).toContain("type=tmpfs,dst=/home/sandbox,tmpfs-mode=0700,U=true,noexec,nosuid,nodev");
  expect(argv.join("\n")).not.toContain("tmpfs-size");
  expect(argv.join("\n")).not.toContain("tmpfs-nr_inodes");
});

// Kills: bounding only one tmpfs mount, giving both mounts the whole budget, rounding the byte
// count wrongly, passing an unaligned split the kernel would round up anyway, or dropping the
// limit.
test("mount arguments split the disk budget across the tmpfs mounts when diskGiB is set", () => {
  const small = podmanCreateArgv({ ...base, limits: { ...limits, diskGiB: 0.001 } });
  expect(small).toContain(
    "type=tmpfs,dst=/tmp,tmpfs-mode=1777,U=true,noexec,nosuid,nodev,tmpfs-size=589824",
  );
  expect(small).toContain(
    "type=tmpfs,dst=/home/sandbox,tmpfs-mode=0700,U=true,noexec,nosuid,nodev,tmpfs-size=589824",
  );
  for (const option of small) {
    const size = /tmpfs-size=(\d+)/.exec(option)?.[1];
    if (size !== undefined) expect(Number(size) % 65_536).toBe(0);
  }
  const whole = podmanCreateArgv({ ...base, limits: { ...limits, diskGiB: 2 } });
  expect(whole).toContain(
    "type=tmpfs,dst=/tmp,tmpfs-mode=1777,U=true,noexec,nosuid,nodev,tmpfs-size=1073741824",
  );
  expect(whole).toContain(
    "type=tmpfs,dst=/home/sandbox,tmpfs-mode=0700,U=true,noexec,nosuid,nodev,tmpfs-size=1073741824",
  );
});

// Kills: dropping the inode limit, bounding only one tmpfs mount with it, or splitting the odd
// count into equal halves.
test("mount arguments split the inode budget across the tmpfs mounts when inodes is set", () => {
  const argv = podmanCreateArgv({ ...base, limits: { ...limits, inodes: 4097 } });
  expect(argv).toContain(
    "type=tmpfs,dst=/tmp,tmpfs-mode=1777,U=true,noexec,nosuid,nodev,tmpfs-nr_inodes=2048",
  );
  expect(argv).toContain(
    "type=tmpfs,dst=/home/sandbox,tmpfs-mode=0700,U=true,noexec,nosuid,nodev,tmpfs-nr_inodes=2049",
  );
  expect(argv.join("\n")).not.toContain("tmpfs-size");
});

// Kills: losing one budget when both are set, or emitting the options in an order Podman rejects.
test("mount arguments carry the split disk and inode budgets together", () => {
  const argv = podmanCreateArgv({
    ...base,
    limits: { ...limits, diskGiB: 0.001, inodes: 4097 },
  });
  expect(argv).toContain(
    "type=tmpfs,dst=/tmp,tmpfs-mode=1777,U=true,noexec,nosuid,nodev,tmpfs-size=589824,tmpfs-nr_inodes=2048",
  );
  expect(argv).toContain(
    "type=tmpfs,dst=/home/sandbox,tmpfs-mode=0700,U=true,noexec,nosuid,nodev,tmpfs-size=589824,tmpfs-nr_inodes=2049",
  );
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
  const state = await quotaLease("disk-inodes", { ...limits, inodes: 1 });
  try {
    const refused = await state.applier
      .installEntries([file("one")])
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
