import type {
  ArchiveEntry,
  IsolationLeaseOptions,
  IsolationUnit,
  LeaseState,
  WorkspaceApplier,
  WorkspacePublisher,
} from "@cell/executor";

import {
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, failure, harness, limits, rejectionReason } from "./harness.js";
import "./workspace-clear-timeout-case.js";

type Quota = { bytes: number; entries: number };

async function fixture(
  remaining?: () => Quota,
  workspaceHelperScript?: string,
): Promise<{
  backend: Awaited<ReturnType<typeof harness>>["backend"];
  root: string;
  workspace: string;
  parent: string;
  argvLog: string;
  unit: IsolationUnit;
  applier: WorkspaceApplier;
}> {
  const state = await harness({
    workspaceSync: true,
    delaySeconds: 1,
    ...(workspaceHelperScript === undefined ? {} : { workspaceHelperScript }),
  });
  const parent = join(state.root, "workspaces");
  const workspace = join(parent, "sync");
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
    const next = join(parent, "sync");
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

// Kills: admitting exec during a batch, validating its request before the batch refuses it,
// applying before staging the full batch, or publishing after cancellation.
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
    const invalid = { ...command, execId: "../during-sync" };
    expect(await rejectionReason(state.unit.spawn(invalid))).toContain(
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

// Kills: unpausing between removal, installation, or the actual manifest commit.
test("WorkspaceSync holds one pause through removals, installations and manifest commit", async () => {
  const state = await fixture();
  const lease = (): { state: "active"; expiresAt: number } => ({
    state: "active",
    expiresAt: 100,
  });
  const metadata = { mode: 0o640, size: 3, mtime: 10123, type: "file" } as const;
  const sha256 = createHash("sha256").update("abc").digest("hex");
  const old = { ...metadata, path: "before", size: 0, type: "directory" } as const;
  const next = { ...metadata, path: "before", sha256 };
  const added = { ...metadata, path: "after", sha256 };
  try {
    await mkdir(join(state.workspace, old.path));
    let commits = 0;
    const sync = new WorkspaceSync(
      () => 1,
      () => "plan",
      state.applier,
      () =>
        Promise.resolve({
          commit: (): boolean => {
            const log = readFileSync(state.argvLog, "utf8");
            expect(log.match(/^pause$/gm)).toEqual(["pause"]);
            expect(log.match(/^unshare$/gm)).toEqual(["unshare"]);
            expect(log).not.toMatch(/^unpause$/m);
            expect(readdirSync(state.workspace).sort()).toEqual(["after", "before"]);
            expect(readFileSync(join(state.workspace, "after"), "utf8")).toBe("abc");
            expect(readFileSync(join(state.workspace, "before"), "utf8")).toBe("abc");
            commits += 1;
            return true;
          },
        }),
      [old],
      true,
    );
    const plan = await sync.plan("sync", lease, [next, added]);
    expect(plan).toMatchObject({ need: ["after", "before"], remove: ["before"] });
    expect(
      await sync.apply("sync", lease, new AbortController().signal, plan.planId, 6, {
        read: () => Promise.resolve({ bytes: 6, entries: [file("after"), file("before")] }),
      }),
    ).toEqual({ applied: 2, bytes: 6 });
    expect(commits).toBe(1);
    expect(sync.isReady()).toBe(true);
    expect((await readFile(state.argvLog, "utf8")).match(/^unpause$/gm)).toEqual(["unpause"]);
  } finally {
    await cleanup(state.root);
  }
});

async function replacementSync(
  applier: WorkspaceApplier,
  lease: () => LeaseState,
  signal: AbortSignal,
  publish: WorkspacePublisher,
): Promise<{ applied: number; bytes: number }> {
  const metadata = { mode: 0o640, mtime: 10123, type: "file" } as const;
  const before = {
    ...metadata,
    path: "old",
    size: 6,
    sha256: createHash("sha256").update("before").digest("hex"),
  };
  const after = {
    ...metadata,
    path: "new",
    size: 3,
    sha256: createHash("sha256").update("abc").digest("hex"),
  };
  const sync = new WorkspaceSync(
    () => 1,
    () => "plan",
    applier,
    publish,
    [before],
    true,
  );
  const plan = await sync.plan("sync", lease, [after]);
  expect(plan).toMatchObject({ need: ["new"], remove: ["old"] });
  return await sync.apply("sync", lease, signal, plan.planId, 3, {
    read: () => Promise.resolve({ bytes: 3, entries: [file("new")] }),
  });
}

// Kills: deleting the lease check immediately before transaction.commit(signal).
test("an abort after helper completion prevents manifest commit", async () => {
  const state = await fixture();
  const abort = new AbortController();
  let admitted = false;
  let commits = 0;
  let manifest = "old";
  try {
    if (state.applier.applyBatch === undefined) throw new Error("missing transaction support");
    await writeFile(join(state.workspace, "old"), "before");
    // Promise resolution probes then after the successful helper returns its transaction.
    Object.defineProperty(Object.prototype, "then", {
      configurable: true,
      get(this: object): undefined {
        if (admitted && Object.hasOwn(this, "admit") && Object.hasOwn(this, "commit")) {
          abort.abort();
        }
        return undefined;
      },
    });
    const result = await failure(
      state.applier.applyBatch(["old"], [file("new")], abort.signal, () =>
        Promise.resolve({
          admit: () => {
            admitted = true;
            return true;
          },
          commit: () => {
            commits += 1;
            manifest = "new";
            return Promise.resolve();
          },
        }),
      ),
    );
    expect(result).toBeInstanceOf(SyncLeaseInvalid);
    expect(admitted).toBe(true);
    expect(await readdir(state.workspace)).toEqual(["new"]);
    expect(commits).toBe(0);
    expect(manifest).toBe("old");
  } finally {
    Reflect.deleteProperty(Object.prototype, "then");
    await cleanup(state.root);
  }
});

// Kills: admitting publication after the lease or request ends during staging.
test.each(["abort", "release"] as const)(
  "%s before the publication permit preserves the previous tree and manifest",
  async (action) => {
    const state = await fixture();
    const abort = new AbortController();
    const lease: LeaseState = { state: "active", expiresAt: 100 };
    let manifest = "old";
    const stage = join(state.parent, ".stage");
    const key = createHash("sha256").update("sync").digest("hex");
    try {
      await writeFile(join(state.workspace, "old"), "before");
      const applied = replacementSync(
        state.applier,
        () => lease,
        abort.signal,
        async () => {
          expect(await readdir(join(stage, key))).toEqual(["0"]);
          expect(await readdir(state.workspace)).toEqual(["old"]);
          if (action === "abort") abort.abort();
          else lease.state = "released";
          return {
            commit: (): boolean => {
              manifest = "new";
              return true;
            },
          };
        },
      );
      expect(await failure(applied)).toBeInstanceOf(SyncLeaseInvalid);
      expect(manifest).toBe("old");
      expect(await readdir(state.workspace)).toEqual(["old"]);
      expect(await readFile(join(state.workspace, "old"), "utf8")).toBe("before");
      expect(await readdir(stage)).toEqual([]);
      expect(await readFile(state.argvLog, "utf8")).toMatch(/^unpause$/m);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: late markers, early clearance, or changing `if (unfinished || error instanceof WorkspaceHelperUnproven) controls.retire();` to `if (error instanceof WorkspaceHelperUnproven) controls.retire();`.
test.each(["commit", "crash"] as const)(
  "a durable lease marker survives publication until manifest %s",
  async (outcome) => {
    const state = await fixture();
    const lease = (): LeaseState => ({ state: "active", expiresAt: 100 });
    const interrupted = new Error("simulated publisher crash");
    const key = createHash("sha256").update("sync").digest("hex");
    const marker = join(state.parent, ".stage", `${key}.publish`);
    const signal = new AbortController().signal;
    try {
      await writeFile(join(state.workspace, "old"), "before");
      expect(await state.backend.hasUnfinishedWorkspacePublish("sync")).toBe(false);
      const result = replacementSync(state.applier, lease, signal, async () => {
        expect(await failure(lstat(marker))).toHaveProperty("code", "ENOENT");
        expect(await readdir(state.workspace)).toEqual(["old"]);
        return {
          commit: (): boolean => {
            expect(readdirSync(state.workspace)).toEqual(["new"]);
            expect(readFileSync(marker, "utf8")).toBe("");
            if (outcome === "crash") throw interrupted;
            return true;
          },
        };
      });
      if (outcome === "crash") {
        expect(await failure(result)).toBe(interrupted);
        expect(await rejectionReason(state.applier.removeEntries(["new"]))).toContain(
          "slot must be retired",
        );
        expect((await readFile(state.argvLog, "utf8")).match(/^pause$/gm)).toEqual(["pause"]);
      } else expect(await result).toEqual({ applied: 1, bytes: 3 });
      const unpaused = /^unpause$/m.test(await readFile(state.argvLog, "utf8"));
      expect(unpaused).toBe(outcome === "commit");
      await state.unit.cleanup();
      expect(await state.backend.hasUnfinishedWorkspacePublish("sync")).toBe(outcome === "crash");
      expect(await state.backend.hasUnfinishedWorkspacePublish("other-lease")).toBe(false);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: erasing a previous publish marker when a replacement sync is denied.
test("an aborted resync keeps the marker from the previous interrupted publish", async () => {
  const state = await fixture();
  const abort = new AbortController();
  const lease = (): LeaseState => ({ state: "active", expiresAt: 100 });
  try {
    const stage = join(state.parent, ".stage");
    await mkdir(stage, { mode: 0o700 });
    const key = createHash("sha256").update("sync").digest("hex");
    const name = `${key}.publish`;
    await writeFile(join(stage, name), "", { mode: 0o600 });
    await writeFile(join(state.workspace, "old"), "before");
    const result = replacementSync(state.applier, lease, abort.signal, () => {
      abort.abort();
      return Promise.resolve({ commit: () => false });
    });
    expect(await failure(result)).toBeInstanceOf(SyncLeaseInvalid);
    expect(await readdir(stage)).toEqual([name]);
    expect(await state.backend.hasUnfinishedWorkspacePublish("sync")).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: following a marker symlink, or treating malformed marker state as a clean workspace.
test("the restart check rejects a symlink instead of following it", async () => {
  const state = await fixture();
  try {
    const stage = join(state.parent, ".stage");
    await mkdir(stage, { mode: 0o700 });
    const key = createHash("sha256").update("sync").digest("hex");
    await symlink("missing", join(stage, `${key}.publish`));
    expect(await failure(state.backend.hasUnfinishedWorkspacePublish("sync"))).toBeInstanceOf(
      SyncUnavailable,
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: dropping lexical root confinement or rejecting every parent component in a link target.
test("allows an internal parent reference and rejects a link outside the workspace", async () => {
  const state = await fixture();
  try {
    await mkdir(join(state.workspace, "dir"));
    const link = { ...file("dir/link", ""), type: "symlink" };
    expect(
      await state.applier
        .installEntries([{ ...link, link: "../../outside" }])
        .catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
    expect(await readdir(join(state.workspace, "dir"))).toEqual([]);
    await state.applier.installEntries([{ ...link, link: "../inside" }]);
    expect(await readlink(join(state.workspace, "dir/link"))).toBe("../inside");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: admitting a link target that traverses a protected .git or node_modules component.
test("rejects a link target through a protected component", async () => {
  const state = await fixture();
  try {
    await mkdir(join(state.workspace, "dir"));
    const link = { ...file("dir/link", ""), type: "symlink" };
    for (const target of ["../.git/config", "../.GIT/HEAD", "../node_modules/pkg"]) {
      expect(
        await state.applier
          .installEntries([{ ...link, link: target }])
          .catch((error: unknown) => error),
      ).toBeInstanceOf(SyncReject);
    }
    expect(await readdir(join(state.workspace, "dir"))).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: admitting nested workspace mounts that would put a staging sibling inside another mount.
test("workspace mounts must be flat under the configured workspace root", async () => {
  const state = await fixture();
  try {
    const nested = join(state.workspace, "nested");
    await mkdir(nested);
    expect(
      await rejectionReason(
        state.backend.createLease({
          kind: "terminal",
          leaseId: "nested",
          limits,
          workspaceRoot: nested,
        }),
      ),
    ).toContain("workspace root");
    expect(await readFile(state.argvLog, "utf8")).not.toContain("cell-nested");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: failing to recover same-lease staging, sweeping another lease, or following residue links.
test("installation and workspace removal sweep only the same lease's staging residue", async () => {
  const state = await fixture();
  try {
    const stage = join(state.parent, ".stage");
    const ours = join(stage, createHash("sha256").update("sync").digest("hex"));
    const otherKey = createHash("sha256").update("other").digest("hex");
    const theirs = join(stage, otherKey);
    const outside = join(state.root, "outside");
    await mkdir(stage, { mode: 0o700 });
    await mkdir(theirs);
    await mkdir(outside);
    await writeFile(join(outside, "sentinel"), "kept");
    await mkdir(ours, { mode: 0o700 });
    await symlink(outside, join(ours, "0"));
    await mkdir(join(ours, "1"));
    await state.applier.installEntries([file("result")]);
    expect(await readdir(stage)).toEqual([otherKey]);
    expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("kept");
    const collected = join(stage, createHash("sha256").update("collect").digest("hex"));
    await mkdir(collected, { mode: 0o700 });
    await writeFile(join(collected, "0"), "stale");
    await writeFile(`${collected}.publish`, "", { mode: 0o600 });
    await state.unit.cleanup();
    const derived = join(state.parent, "collect");
    await mkdir(derived);
    await state.backend.removeWorkspaceTree("collect");
    expect(await failure(lstat(derived))).toHaveProperty("code", "ENOENT");
    expect(await failure(lstat(collected))).toHaveProperty("code", "ENOENT");
    expect(await failure(lstat(`${collected}.publish`))).toHaveProperty("code", "ENOENT");
    expect(await readdir(stage)).toEqual([otherKey]);
    expect(await readFile(join(state.workspace, "result"), "utf8")).toBe("abc");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: starting a helper or creating a marker for an empty transaction.
test("an empty sync commits without a helper", async () => {
  const state = await fixture();
  try {
    const lease = (): LeaseState => ({ state: "active", expiresAt: 100 });
    const sync = new WorkspaceSync(
      () => 1,
      () => "empty",
      state.applier,
      () => Promise.resolve({ commit: () => true }),
    );
    const plan = await sync.plan("sync", lease, []);
    expect(
      await sync.apply("sync", lease, new AbortController().signal, plan.planId, 0, {
        read: () => Promise.resolve({ bytes: 0, entries: [] }),
      }),
    ).toEqual({ applied: 0, bytes: 0 });
    expect(await readFile(state.argvLog, "utf8")).not.toMatch(/^unshare$/m);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: changing the resume condition to !unfinished after a clean post-permit helper failure, or retiring that lease.
test("a partial removal can be replanned on the same lease", async () => {
  const state = await fixture(undefined, 'set -- "$@" removal-mount');
  const lease = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const dir = { path: "dir", type: "directory", mode: 0o700, size: 0, mtime: 0 } as const;
  let id = 0;
  try {
    await mkdir(join(state.workspace, "dir"));
    await writeFile(join(state.workspace, "dir", "untracked"), "x");
    const managed = join(state.workspace, "dir", "foreign");
    await mkdir(managed);
    await writeFile(join(managed, "mounted"), "x");
    const sync = new WorkspaceSync(
      () => 1,
      () => String(id++),
      state.applier,
      () => Promise.resolve({ commit: () => true }),
      [dir],
      true,
    );
    const first = await sync.plan("sync", lease, []);
    const reader = {
      read: (): Promise<{ bytes: number; entries: ArchiveEntry[] }> =>
        Promise.resolve({ bytes: 0, entries: [] }),
    };
    expect(
      await failure(
        sync.apply("sync", lease, new AbortController().signal, first.planId, 0, reader),
      ),
    ).toBeInstanceOf(SyncReject);
    expect((await readFile(state.argvLog, "utf8")).match(/^unpause$/gm)).toEqual(["unpause"]);
    expect(sync.isReady()).toBe(false);
    expect(await state.backend.hasUnfinishedWorkspacePublish("sync")).toBe(true);
    expect((await lstat(managed)).isDirectory()).toBe(true);
    await cleanup(managed);
    await state.applier.removeEntries(["dir/untracked"]);
    const retry = await sync.plan("sync", lease, [], [dir]);
    expect(
      await sync.apply("sync", lease, new AbortController().signal, retry.planId, 0, reader),
    ).toEqual({ applied: 0, bytes: 0 });
    expect(sync.isReady()).toBe(true);
    expect(await state.backend.hasUnfinishedWorkspacePublish("sync")).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});
