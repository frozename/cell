import type { DependencyFetchRequest } from "@cell/backends";
import type { ManifestEntry } from "@cell/contract";
import type {
  ArchiveEntry,
  IsolationLeaseOptions,
  IsolationUnit,
  RunPrepareContext,
  WorkspaceApplier,
} from "@cell/executor";

import {
  InputSlots,
  runPrepare,
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  TupleLocks,
  WorkspaceSync,
} from "@cell/executor";
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { digest, encoder, registry, relax, signal, store } from "../linux/dependency-fixtures.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const dependencyCacheRoot = join(root, "dependency-cache-applier");
const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 5, outputMaxBytes: 4096 };
const lockfile = encoder.encode(
  '{"lockfileVersion":1,"workspaces":{"":{"name":"root"},"packages/a":{"name":"a"}},"packages":{}}',
);

function makeBackend(): LinuxContainerBackend {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("Linux identity unavailable");
  return new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot,
    podmanPath: "/usr/bin/podman",
    imageAllowlist: [image],
    envAllowlist: [],
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: uid,
    serviceGid: gid,
    identityProvider: () => ({ uid, gid }),
  });
}

async function fetchFixture({ staging }: DependencyFetchRequest): Promise<{ ok: true }> {
  const tree = join(staging, "tree");
  const member = join(tree, "packages", "a", "node_modules");
  await mkdir(join(tree, "node_modules", "pkg"), { recursive: true });
  await mkdir(member, { recursive: true });
  await writeFile(join(tree, "node_modules", "pkg", "index.js"), "dependency file\n");
  await symlink("../../../node_modules/pkg", join(member, "dep"));
  return { ok: true };
}

function makeDependencyBackend(): LinuxContainerBackend {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("Linux identity unavailable");
  return new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot,
    dependencyCacheRoot,
    podmanPath: "/usr/bin/podman",
    imageAllowlist: [image],
    envAllowlist: [],
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: uid,
    serviceGid: gid,
    identityProvider: () => ({ uid, gid }),
    registry,
    dependencyFetcher: fetchFixture,
  });
}

async function withWorkspace(
  leaseId: string,
  run: (unit: IsolationUnit, applier: WorkspaceApplier) => Promise<void>,
  remaining?: IsolationLeaseOptions["workspaceStorageRemaining"],
): Promise<void> {
  const backend = makeBackend();
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(dependencyRoot, { recursive: true });
  const workspace = join(workspaceRoot, leaseId);
  await mkdir(join(workspace, "node_modules"), { recursive: true });
  try {
    const unit = await backend.createLease({
      leaseId,
      kind: "terminal",
      workspaceRoot: workspace,
      limits,
      ...(remaining === undefined ? {} : { workspaceStorageRemaining: remaining }),
    });
    try {
      if (unit.workspaceApplier === undefined)
        throw new Error("Linux workspace applier unavailable");
      await run(unit, unit.workspaceApplier);
    } finally {
      await unit.cleanup();
    }
  } finally {
    await backend.removeWorkspaceTree(leaseId);
  }
}

async function runInUnit(
  unit: IsolationUnit,
  execId: string,
  argv: readonly [string, ...string[]],
): Promise<string> {
  const child = await unit.spawn({
    execId,
    argv,
    cwd: ".",
    env: {},
    limits,
    signal: new AbortController().signal,
    stdin: new ReadableStream({
      start(controller): void {
        controller.close();
      },
    }),
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit.rc, stderr).toBe(0);
  return stdout;
}

function file(path: string, contents = "data"): ArchiveEntry {
  const data = new TextEncoder().encode(contents);
  return {
    path,
    data,
    size: data.length,
    mode: 0o640,
    sparse: false,
    type: "file",
    mtime: "10.123",
  };
}

// Kills: leaving the service owner on staged entries or using unshare UID 1000 directly.
test("real Podman publishes files and directories owned by unit uid and gid 1000", async () => {
  await withWorkspace("sync-owner", async (unit, applier) => {
    await applier.installEntries([
      file("dir/result"),
      { ...file("dir", ""), type: "directory", mode: 0o750 },
      { ...file("dir/link", ""), type: "symlink", link: "result" },
    ]);
    expect(
      await runInUnit(unit, "stat-owner", [
        "stat",
        "-c",
        "%u:%g %a",
        "dir",
        "dir/result",
        "dir/link",
      ]),
    ).toBe("1000:1000 750\n1000:1000 640\n1000:1000 777\n");
    expect(await runInUnit(unit, "read-installed", ["cat", "dir/link"])).toBe("data");
  });
}, 60_000);

// Kills: following a leaf or ancestor symlink left by a prior invocation in the real user namespace.
test("real Podman cannot use a prior symlink to install or remove outside the mount", async () => {
  const outside = join(root, "outside-sync-sentinel");
  await writeFile(outside, "unchanged");
  try {
    await withWorkspace("sync-nofollow", async (unit, applier) => {
      await runInUnit(unit, "plant-link", ["ln", "-s", root, "redirect"]);
      expect(
        await applier
          .installEntries([file("redirect/outside-sync-sentinel")])
          .catch((error: unknown) => error),
      ).toBeInstanceOf(SyncReject);
      expect(
        await applier
          .removeEntries(["redirect/outside-sync-sentinel"])
          .catch((error: unknown) => error),
      ).toBeInstanceOf(SyncReject);
      await applier.removeEntries(["redirect"]);
      expect(await runInUnit(unit, "link-removed", ["/bin/sh", "-c", "test ! -L redirect"])).toBe(
        "",
      );
      expect(await readFile(outside, "utf8")).toBe("unchanged");
    });
  } finally {
    await rm(outside, { force: true });
  }
}, 60_000);

// Kills: letting a real lease batch exceed its remaining bytes or inodes.
test("real Podman honors both node storage counters", async () => {
  let remaining = { bytes: 3, entries: 10 };
  await withWorkspace(
    "sync-quota",
    async (unit, applier) => {
      expect(
        await applier.installEntries([file("one")]).catch((error: unknown) => error),
      ).toBeInstanceOf(SyncQuota);
      remaining = { bytes: 10, entries: 1 };
      expect(
        await applier.installEntries([file("one"), file("two")]).catch((error: unknown) => error),
      ).toBeInstanceOf(SyncQuota);
      expect(
        await runInUnit(unit, "quota-refused", ["/bin/sh", "-c", "test ! -e one && test ! -e two"]),
      ).toBe("");
      await applier.installEntries([file("one")]);
      expect(await runInUnit(unit, "quota-accepted", ["cat", "one"])).toBe("data");
    },
    () => remaining,
  );
}, 60_000);

// Kills: spawning helper processes per file or dropping entries in a large batch.
test("real Podman applies 2,000 files in under 15 seconds", async () => {
  await withWorkspace("sync-batch", async (unit, applier) => {
    const entries = Array.from({ length: 2000 }, (_, i) => file(`entry-${String(i)}`));
    const started = performance.now();
    await applier.installEntries(entries);
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(
      await runInUnit(unit, "count-batch", ["/bin/sh", "-c", "set -- entry-*; printf '%s' \"$#\""]),
    ).toBe("2000");
  });
}, 60_000);

function manifestFile(path: string, contents: string): ManifestEntry {
  return {
    path,
    type: "file",
    mode: 0o640,
    mtime: 10_123,
    size: Buffer.byteLength(contents),
    sha256: createHash("sha256").update(contents).digest("hex"),
  };
}

// Kills: losing the old tree on a pre-commit abort or failing to publish replacements into the mounted workspace.
test.each(["commit", "abort"] as const)(
  "real Podman exec reads the exact tree after WorkspaceSync %s",
  async (action) => {
    const leaseId = `sync-d10-${action}`;
    await withWorkspace(leaseId, async (unit, applier) => {
      const abort = new AbortController();
      const lease = () => ({ state: "active", expiresAt: 100 }) as const;
      let planId = 0;
      let committed: readonly ManifestEntry[] = [];
      const sync = new WorkspaceSync(
        () => 1,
        () => String(++planId),
        applier,
        (manifest) => {
          if (action === "abort" && manifest[0]?.path === "new") abort.abort();
          return Promise.resolve({
            commit: (): boolean => {
              committed = manifest;
              return true;
            },
          });
        },
      );
      const apply = async (path: string, content: string): Promise<void> => {
        const plan = await sync.plan(leaseId, lease, [manifestFile(path, content)]);
        const entry = file(path, content);
        await sync.apply(leaseId, lease, abort.signal, plan.planId, entry.size, {
          read: () => Promise.resolve({ bytes: entry.size, entries: [entry] }),
        });
      };
      await apply("old", "before");
      const replaced = apply("new", "after");
      if (action === "abort")
        expect(await replaced.catch((error: unknown) => error)).toBeInstanceOf(SyncLeaseInvalid);
      else await replaced;
      const expected = action === "abort" ? "old" : "new";
      expect(committed.map(({ path }) => path)).toEqual([expected]);
      expect(
        await runInUnit(unit, "list-synced", [
          "find",
          ".",
          "-mindepth",
          "1",
          "-path",
          "./node_modules",
          "-prune",
          "-o",
          "-print",
        ]),
      ).toBe(`./${expected}\n`);
      expect(await runInUnit(unit, "read-synced", ["cat", expected])).toBe(
        action === "abort" ? "before" : "after",
      );
    });
  },
  60_000,
);

// Kills: measuring link targets, deleting through an outside-pointing symlink, or failing to remove subordinate-UID entries.
test("measures and reclaims a retained Linux workspace without following symlinks", async () => {
  const backend = makeBackend();
  const leaseId = "gc-links";
  const outside = await mkdtemp(join(tmpdir(), "cell-gc-outside-"));
  try {
    await writeFile(join(outside, "sentinel"), new Uint8Array(64 * 1024));
    await withWorkspace(leaseId, async (unit) => {
      expect(
        await runInUnit(unit, "gc-input", [
          "/bin/sh",
          "-c",
          'printf data > input && ln -s "$1" outside',
          "gc-input",
          outside,
        ]),
      ).toBe("");
      await unit.cleanup();
      const usage = await backend.measureWorkspaceTree(leaseId);
      // The root, input, the outside symlink and the node_modules mount point.
      expect(usage?.inodes).toBe(4);
      expect(usage?.bytes).toBeGreaterThan(0);
      expect(usage?.bytes).toBeLessThan(64 * 1024);
      await backend.removeWorkspaceTree(leaseId);
      expect(await backend.measureWorkspaceTree(leaseId)).toBeUndefined();
    });
    expect((await readFile(join(outside, "sentinel"))).length).toBe(64 * 1024);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
}, 60_000);

// Kills: rejecting nested node_modules or .git children during a requested real removal.
test("real Podman removal deletes nested dependency and VCS directories", async () => {
  await withWorkspace("sync-nested-removal", async (unit, applier) => {
    await runInUnit(unit, "plant-nested", [
      "/bin/sh",
      "-c",
      "mkdir -p src/node_modules/x src/.git && " +
        "printf x > src/node_modules/x/index.js && printf ref > src/.git/HEAD",
    ]);
    await applier.removeEntries(["src"]);
    expect(await runInUnit(unit, "src-gone", ["/bin/sh", "-c", "test ! -e src"])).toBe("");
  });
}, 60_000);

// Kills: following a symlinked node_modules planted inside a removed directory on the real backend.
test("real Podman removal unlinks a symlinked node_modules without touching its target", async () => {
  const outside = join(root, "outside-removal-sentinel");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "sentinel"), "unchanged");
  try {
    await withWorkspace("sync-linked-modules", async (unit, applier) => {
      await runInUnit(unit, "plant-link", [
        "/bin/sh",
        "-c",
        'mkdir -p src && ln -s "$1" src/node_modules',
        "plant-link",
        outside,
      ]);
      await applier.removeEntries(["src"]);
      expect(await runInUnit(unit, "src-gone", ["/bin/sh", "-c", "test ! -e src"])).toBe("");
      expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("unchanged");
      expect((await lstat(outside)).isDirectory()).toBe(true);
    });
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
}, 60_000);

// Kills: letting a requested removal reach a managed member mount point on the real backend.
test("real Podman refuses a requested removal covering a managed dependency view", async () => {
  const backend = makeDependencyBackend();
  const leaseId = "sync-managed-view";
  await mkdir(join(root, "podman", "home"), { recursive: true });
  await mkdir(join(root, "podman", "config"), { recursive: true });
  await writeFile(
    join(root, "podman", "containers.conf"),
    '[engine]\ncgroup_manager = "systemd"\n',
  );
  const workspace = join(workspaceRoot, leaseId);
  await mkdir(join(workspace, "node_modules"), { recursive: true });
  await mkdir(join(workspace, "packages", "a"), { recursive: true });
  await writeFile(join(workspace, "bun.lock"), lockfile);
  await writeFile(join(workspace, "package.json"), '{"name":"root","workspaces":["packages/*"]}');
  await writeFile(join(workspace, "packages", "a", "package.json"), '{"name":"a"}');
  try {
    const unit = await backend.createLease({
      leaseId,
      kind: "check",
      workspaceRoot: workspace,
      limits,
    });
    try {
      const { dependencies, workspaceApplier } = unit;
      if (dependencies === undefined || workspaceApplier === undefined)
        throw new Error("Linux lease is missing prepare or sync");
      const prepared = await runPrepare({
        preparer: dependencies,
        namespace: "d".repeat(64),
        leaseId,
        store: store(),
        locks: new TupleLocks(),
        slots: new InputSlots(),
        bun: "1.4.3",
        lockfileDigest: digest(lockfile),
        client: "integration-client",
        prepareNetwork: "registry",
        kind: "check",
        signal,
        nowS: (): number => 0,
        leaseError: (): undefined => undefined,
        retire: (reason): void => {
          throw new Error(reason);
        },
      } satisfies RunPrepareContext);
      expect(prepared).toMatchObject({ ok: true });
      // The :U bind chowns the workspace to the unit uid, so fixtures planted
      // after prepare must go through the unit, not the host filesystem.
      await runInUnit(unit, "plant-managed", ["/bin/sh", "-c", "printf kept > packages/a/managed"]);
      for (const [index, path] of ["packages/a", "packages"].entries()) {
        expect(
          await workspaceApplier.removeEntries([path]).catch((error: unknown) => error),
        ).toBeInstanceOf(SyncReject);
        expect(
          await runInUnit(unit, `managed-kept-${String(index)}`, ["cat", "packages/a/managed"]),
        ).toBe("kept");
      }
      expect((await lstat(join(workspace, "packages", "a", "node_modules"))).isDirectory()).toBe(
        true,
      );
      expect(
        await runInUnit(unit, "dep-visible", ["cat", "packages/a/node_modules/dep/index.js"]),
      ).toBe("dependency file\n");
    } finally {
      await unit.cleanup();
    }
  } finally {
    await relax(dependencyCacheRoot);
    await rm(dependencyCacheRoot, { recursive: true, force: true });
    await backend.removeWorkspaceTree(leaseId);
  }
}, 120_000);
