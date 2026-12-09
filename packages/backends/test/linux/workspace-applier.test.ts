import type {
  ArchiveEntry,
  IsolationLeaseOptions,
  IsolationUnit,
  WorkspaceApplier,
} from "@cell/executor";

import { SyncLeaseInvalid, SyncQuota, SyncReject, SyncUnavailable } from "@cell/executor";
import { expect, test } from "bun:test";
import { lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, limits, rejectionReason } from "./harness.js";

type Quota = { bytes: number; entries: number };

async function fixture(remaining?: () => Quota): Promise<{
  backend: Awaited<ReturnType<typeof harness>>["backend"];
  root: string;
  workspace: string;
  parent: string;
  argvLog: string;
  unit: IsolationUnit;
  applier: WorkspaceApplier;
}> {
  const state = await harness({ workspaceSync: true, delaySeconds: 1 });
  const parent = join(state.root, "workspaces");
  const workspace = join(parent, "retained");
  try {
    await mkdir(workspace);
    const options = {
      kind: "terminal",
      leaseId: "sync",
      limits: { ...limits, timeoutS: 5 },
      workspaceRoot: workspace,
      ...(remaining === undefined ? {} : { workspaceStorageRemaining: remaining }),
    } satisfies IsolationLeaseOptions;
    const unit = await state.backend.createLease(options);
    expect(unit.workspaceApplier).toBeDefined();
    if (unit.workspaceApplier === undefined)
      throw new Error("Linux lease did not expose a workspace applier");
    return { ...state, workspace, parent, unit, applier: unit.workspaceApplier };
  } catch (error) {
    await cleanup(state.root);
    throw error;
  }
}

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

// Kills: launching a helper for a traversal or a protected path.
test("rejects invalid and protected paths before launching Podman", async () => {
  const state = await fixture();
  try {
    for (const path of [
      "../outside",
      "/absolute",
      "nested/../file",
      "nested/.GiT/state",
      "node_modules/dep",
    ]) {
      expect(
        await state.applier.installEntries([file(path)]).catch((error: unknown) => error),
      ).toBeInstanceOf(SyncReject);
      expect(
        await state.applier.removeEntries([path]).catch((error: unknown) => error),
      ).toBeInstanceOf(SyncReject);
    }
    expect(await readFile(state.argvLog, "utf8")).not.toContain("\nunshare\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: mounting the staging sibling or allowing a released applier to target a reused lease id.
test("keeps stage unmountable and binds an applier to its original lease instance", async () => {
  const { applier, backend, parent, root } = await fixture();
  try {
    await backend.releaseUnit("sync");
    const workspaceRoot = join(parent, ".stage");
    await mkdir(workspaceRoot);
    const options = { leaseId: "sync", kind: "terminal", limits } as const;
    expect(await rejectionReason(backend.createLease({ ...options, workspaceRoot }))).toContain(
      "workspace root",
    );
    const next = join(parent, "next");
    await mkdir(next);
    const unit = await backend.createLease({ ...options, workspaceRoot: next });
    try {
      expect(
        await applier.installEntries([file("stale")]).catch((error: unknown) => error),
      ).toBeInstanceOf(SyncLeaseInvalid);
      expect(await readdir(next)).toEqual([]);
    } finally {
      await unit.cleanup();
    }
  } finally {
    await cleanup(root);
  }
});

// Kills: following a symlink parent or modifying a symlink target instead of its leaf.
test("never follows symlinks during removal or installation", async () => {
  const { applier, root, workspace } = await fixture();
  try {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "sentinel"), "unchanged");
    await symlink(outside, join(workspace, "redirect"));
    expect(
      await applier.installEntries([file("redirect/sentinel")]).catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
    expect(
      await applier.removeEntries(["redirect/sentinel"]).catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
    expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("unchanged");
    await applier.removeEntries(["redirect"]);
    expect(await readdir(workspace)).toEqual([]);
    expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("unchanged");
  } finally {
    await cleanup(root);
  }
});

// Kills: bypassing the invocation gate, staging inside the workspace, or writing the live file in place.
test("excludes pending invocations and stages a batch beside the mounted workspace", async () => {
  const state = await fixture();
  try {
    const pending = state.unit.spawn({
      execId: "sync-busy",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      limits: { ...limits, timeoutS: 5 },
      signal: new AbortController().signal,
      stdin: new ReadableStream({
        start(controller): void {
          controller.close();
        },
      }),
    });
    expect(await rejectionReason(state.applier.removeEntries(["old"]))).toContain("invocation");
    const child = await pending;
    expect(
      await state.applier.installEntries([file("new")]).catch((error: unknown) => error),
    ).toBeInstanceOf(SyncUnavailable);
    expect((await child.exited).rc).toBe(0);
    await state.applier.installEntries([file("new")]);
    expect(await readdir(state.workspace)).toEqual(["new"]);
    expect(await readdir(state.parent)).toContain(".stage");
    expect(await readdir(join(state.parent, ".stage"))).toEqual([]);
    expect(await readFile(join(state.workspace, "new"), "utf8")).toBe("abc");
    expect(await readFile(state.argvLog, "utf8")).toMatch(
      /\npause\ncell-sync\n[\s\S]*\nunshare\n[\s\S]*\nunpause\ncell-sync\n/,
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: checking only bytes or only entries, or starting staging before checking remaining storage.
test("both quota counters are checked before starting the helper or writing any entries", async () => {
  let remaining = { bytes: 2, entries: 10 };
  const state = await fixture(() => remaining);
  try {
    expect(
      await state.applier.installEntries([file("first")]).catch((error: unknown) => error),
    ).toBeInstanceOf(SyncQuota);
    remaining = { bytes: 100, entries: 1 };
    expect(
      await state.applier
        .installEntries([file("first"), file("second")])
        .catch((error: unknown) => error),
    ).toBeInstanceOf(SyncQuota);
    expect(await readdir(state.workspace)).toEqual([]);
    expect(await Bun.file(state.argvLog).text()).not.toContain("\nunshare\n");
    expect(
      await lstat(join(state.parent, ".stage")).catch((error: unknown) => error),
    ).toHaveProperty("code", "ENOENT");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: using a sibling stage symlink, following a newly installed link, or publishing directory metadata before descendants.
test("stage is no-follow and metadata survives publication", async () => {
  const { applier, root, parent, workspace } = await fixture();
  try {
    const outside = join(root, "outside");
    await mkdir(outside);
    const stage = join(parent, ".stage");
    await symlink(outside, stage);
    expect(
      await applier.installEntries([file("first")]).catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
    expect(await readdir(outside)).toEqual([]);
    await cleanup(stage);
    const directory = { ...file("dir", ""), type: "directory", mode: 0o700 };
    const link = { ...file("dir/link", ""), type: "symlink", link: "leaf" };
    await applier.installEntries([file("dir/leaf"), link, directory]);
    expect(await readlink(join(workspace, "dir", "link"))).toBe("leaf");
    expect((await lstat(join(workspace, "dir"))).mtimeMs).toBe(10_123);
    expect((await lstat(join(workspace, "dir", "leaf"))).mode & 0o777).toBe(0o640);
    expect(
      await applier.installEntries([file("dir/link/escape")]).catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
    await applier.removeEntries(["dir", "dir/leaf", "dir/link"]);
    expect(await readdir(workspace)).toEqual([]);
  } finally {
    await cleanup(root);
  }
});

// Kills: admitting exec during a batch, applying before staging the full batch, or publishing after cancellation.
test("mid-staging abort leaves the live workspace unchanged and permits another command", async () => {
  const state = await fixture();
  const abort = new AbortController();
  let applied: Promise<unknown> | undefined;
  try {
    await writeFile(join(state.workspace, "old"), "before");
    const entries = [
      file("old", "after"),
      ...Array.from({ length: 2000 }, (_, i) => file(`file-${String(i)}`)),
    ];
    applied = state.applier.installEntries(entries, abort.signal).catch((error: unknown) => error);
    const stage = join(state.parent, ".stage");
    const deadline = performance.now() + 3_000;
    while (!(await readdir(stage).catch(() => [])).length) {
      if (performance.now() >= deadline) throw new Error("stage was not created");
      await Bun.sleep(1);
    }
    const command = {
      execId: "during-sync",
      argv: ["tool"] as const,
      cwd: ".",
      env: {},
      limits,
      signal: new AbortController().signal,
      stdin: new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.close();
        },
      }),
    };
    expect(await rejectionReason(state.unit.spawn(command))).toContain(
      "synchronization is in progress",
    );
    abort.abort();
    expect(await applied).toBeInstanceOf(SyncLeaseInvalid);
    expect(await readFile(join(state.workspace, "old"), "utf8")).toBe("before");
    expect(await readdir(state.workspace)).toEqual(["old"]);
    expect(await readdir(stage)).toEqual([]);
    expect((await (await state.unit.spawn(command)).exited).rc).toBe(0);
  } finally {
    abort.abort();
    await applied;
    await cleanup(state.root);
  }
}, 10_000);
