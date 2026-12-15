import type { ManifestEntry } from "@cell/contract";
import type {
  ArchiveEntry,
  IsolationLeaseOptions,
  IsolationUnit,
  WorkspaceApplier,
} from "@cell/executor";

import { SyncLeaseInvalid, SyncQuota, SyncReject, WorkspaceSync } from "@cell/executor";
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 5, outputMaxBytes: 4096 };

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
        const plan = sync.plan(leaseId, lease, [manifestFile(path, content)]);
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
