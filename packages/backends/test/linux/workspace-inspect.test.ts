import {
  LeaseRuntime,
  type LeaseState,
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  type WorkspaceApplier,
  type WorkspacePublisher,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { cleanup, failure, harness, limits } from "./harness.js";

async function withInspector(
  run: (state: {
    workspace: string;
    root: string;
    argvLog: string;
    applier: WorkspaceApplier;
    inspect: NonNullable<WorkspaceApplier["inspect"]>;
  }) => Promise<void>,
  settings: Parameters<typeof harness>[0] = {},
): Promise<void> {
  const state = await harness({ workspaceSync: true, ...settings });
  try {
    const workspace = join(state.root, "workspaces", "inspect");
    await mkdir(workspace);
    const unit = await state.backend.createLease({
      leaseId: "inspect",
      workspaceRoot: workspace,
      kind: "check",
      limits,
    });
    try {
      const applier = unit.workspaceApplier;
      const inspect = applier?.inspect?.bind(applier);
      expect(inspect).toBeDefined();
      if (applier === undefined || inspect === undefined)
        throw new Error("Linux workspace inspector unavailable");
      await run({ ...state, workspace, applier, inspect });
    } finally {
      await unit.cleanup();
    }
  } finally {
    await cleanup(state.root);
  }
}

function active(): AbortSignal {
  return new AbortController().signal;
}

// Kills: dropping precise metadata, hashing the pathname, following links, or pausing for a read-only plan.
test("inspects exact metadata and link text without following targets or pausing", async () => {
  await withInspector(async ({ inspect, root, workspace, argvLog }) => {
    const dir = join(workspace, "dir");
    const name = "\uFEFFé\nfile";
    const file = join(dir, name);
    const redirect = join(workspace, "outside");
    const outside = join(root, "outside");
    const data = Buffer.alloc(70_002, 0xa5);
    await mkdir(outside);
    await writeFile(join(outside, "sentinel"), "outside");
    await mkdir(dir);
    await writeFile(file, data);
    await chmod(file, 0o640);
    await chmod(dir, 0o751);
    await symlink(outside, redirect);
    const [a, b, c] = await Promise.all([
      lstat(dir, { bigint: true }),
      lstat(file, { bigint: true }),
      lstat(redirect, { bigint: true }),
    ]);
    const entries = await inspect(active());
    expect([...entries].sort((left, right) => left.path.localeCompare(right.path))).toEqual([
      { path: "dir", type: "directory", mode: 0o751, mtimeNs: a.mtimeNs },
      {
        path: `dir/${name}`,
        type: "file",
        mode: 0o640,
        mtimeNs: b.mtimeNs,
        sha256: createHash("sha256").update(data).digest("hex"),
        size: data.length,
      },
      { path: "outside", type: "symlink", mtimeNs: c.mtimeNs, link: outside },
    ]);
    const log = await readFile(argvLog, "utf8");
    expect(log).toContain("\nunshare\n");
    expect(log).not.toMatch(/\n(?:un)?pause\n/);
  });
});

// Kills: emitting or descending into protected names, or opening a FIFO for hashing.
test("skips protected subtrees at every depth and reports a FIFO as other", async () => {
  await withInspector(async ({ inspect, workspace }) => {
    await mkdir(join(workspace, "dir"));
    for (const dir of ["node_modules", "dir/.GIT", "dir/NoDe_MoDuLeS"]) {
      await mkdir(join(workspace, dir));
      await writeFile(join(workspace, dir, "invalid\\name"), "must not be visited");
    }
    expect(await Bun.spawn(["/usr/bin/mkfifo", join(workspace, "fifo")]).exited).toBe(0);
    const entries = await inspect(active());
    expect(entries.map(({ path }) => path).sort()).toEqual(["dir", "fifo"]);
    expect(entries.find(({ path }) => path === "dir")).toMatchObject({ type: "directory" });
    expect(entries.find(({ path }) => path === "fifo")).toEqual({ path: "fifo", type: "other" });
  });
});

// Kills: charging the hash budget per pathname rather than per opened file inode.
test("emits both hard links while charging their bytes only once", async () => {
  await withInspector(
    async ({ inspect, workspace }) => {
      await writeFile(join(workspace, "a"), "1234");
      await link(join(workspace, "a"), join(workspace, "b"));
      const digest = createHash("sha256").update("1234").digest("hex");
      const entries = await inspect(active());
      expect(entries.map((entry) => entry.path).sort()).toEqual(["a", "b"]);
      for (const entry of entries) expect(entry).toMatchObject({ type: "file", sha256: digest });
    },
    { workspaceInspectScript: 'set -- "$@" inspection-budget' },
  );
});

// Kills: failing to enforce either budget or translating the helper quota exit as a generic error.
test.each(["entries", "bytes"] as const)("reports quota for excess %s", async (budget) => {
  await withInspector(
    async ({ inspect, workspace }) => {
      if (budget === "entries") {
        for (const name of ["a", "b", "c"]) await writeFile(join(workspace, name), "");
      } else await writeFile(join(workspace, "a"), "12345");
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncQuota);
    },
    { workspaceInspectScript: 'set -- "$@" inspection-budget' },
  );
});

// Kills: raising the real inspection byte cap above 512 MiB or discounting sparse file bytes.
test("charges sparse files against the production byte cap", async () => {
  await withInspector(async ({ inspect, workspace }) => {
    const path = join(workspace, "sparse");
    await writeFile(path, "");
    await truncate(path, 512 * 1024 * 1024 + 1);
    expect(await failure(inspect(active()))).toBeInstanceOf(SyncQuota);
  });
});

// Kills: trusting only the parent FD when the opened entry itself crosses a mount boundary.
test.each(["device", "mount"] as const)("rejects a directory on a foreign %s", async (boundary) => {
  await withInspector(
    async ({ inspect, workspace }) => {
      await mkdir(join(workspace, "foreign"));
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncReject);
    },
    { workspaceInspectScript: `set -- "$@" inspection-${boundary}` },
  );
});

// Kills: accepting a backslash that cannot be represented as a workspace path.
test("rejects backslash names", async () => {
  await withInspector(async ({ inspect, workspace }) => {
    await writeFile(join(workspace, "bad\\name"), "");
    expect(await failure(inspect(active()))).toBeInstanceOf(SyncReject);
  });
});

// Kills: accepting a partial or structurally invalid NDJSON record from a successful helper.
test.each([
  "not-json\n",
  '{"path":"file","type":"other"}',
  '{"path":"dir","type":"directory","mode":493,"mtimeNs":1}\n',
  '{"path":"dir","type":"directory","mode":493,"mtimeNs":"1","extra":0}\n',
  '{"path":"file","type":"file","mode":420,"mtimeNs":"1","size":1,"sha256":"bad"}\n',
  '{"path":"dir/.GIT","type":"other"}\n',
])("rejects malformed inspection stdout %j", async (output) => {
  await withInspector(
    async ({ inspect }) => {
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncReject);
    },
    { workspaceInspectScript: `printf '%s' '${output}'; exit 0` },
  );
});

// Kills: accepting truncated stdout as a complete tree or ignoring the helper output cap.
test("returns quota when helper output exceeds 32 MiB", async () => {
  await withInspector(
    async ({ inspect }) => {
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncQuota);
    },
    { workspaceInspectScript: "exec /usr/bin/head -c 33554433 /dev/zero" },
  );
});

// Kills: output of exactly the cap is treated as truncated and reported as a quota breach.
test("does not report quota for helper output of exactly 32 MiB", async () => {
  await withInspector(
    async ({ inspect }) => {
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncReject);
    },
    { workspaceInspectScript: "exec /usr/bin/head -c 33554432 /dev/zero" },
  );
});

// Kills: ignoring the inspection deadline, using the staging deadline, or treating timeout as malformed output.
test("returns unavailable on a timed-out inspector", async () => {
  await withInspector(
    async ({ inspect }) => {
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncUnavailable);
    },
    { workspaceInspectScript: "exec /bin/sleep 5", workspaceInspectionTimeoutMs: 100 },
  );
});

// Kills: launching a second inspector outside the batch gate or ignoring lease cancellation.
test("keeps inspections exclusive and cancels with the lease signal", async () => {
  await withInspector(
    async ({ inspect, workspace }) => {
      const abort = new AbortController();
      const result = inspect(abort.signal).catch((error: unknown) => error);
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncUnavailable);
      const ready = Bun.file(join(workspace, "../inspection-ready"));
      for (let i = 0; i < 200 && !(await ready.exists()); i++) await Bun.sleep(5);
      expect(await ready.exists()).toBe(true);
      abort.abort();
      expect(await result).toBeInstanceOf(SyncLeaseInvalid);
    },
    { workspaceInspectScript: ': > "$7/../inspection-ready"; exec /bin/sleep 5' },
  );
});

// Kills: dir-mode-drops-special and file-mode-drops-special.
test("preserves all special mode bits in inspected directories and files", async () => {
  await withInspector(
    async ({ inspect, workspace }) => {
      await mkdir(join(workspace, "dir"));
      await writeFile(join(workspace, "file"), "data");
      await chmod(join(workspace, "dir"), 0o751);
      await chmod(join(workspace, "file"), 0o640);
      const entries = await inspect(active());
      expect(entries.find(({ path }) => path === "dir")).toMatchObject({
        type: "directory",
        mode: 0o7751,
      });
      expect(entries.find(({ path }) => path === "file")).toMatchObject({
        type: "file",
        mode: 0o7640,
      });
    },
    { workspaceInspectScript: 'set -- "$@" inspection-special-mode' },
  );
});

// Kills: dir-swap-unchecked.
test("rejects a directory reopened at a different inode", async () => {
  await withInspector(
    async ({ inspect, workspace }) => {
      await mkdir(join(workspace, "target"));
      await mkdir(join(workspace, "alternate"));
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncReject);
    },
    { workspaceInspectScript: 'set -- "$@" inspection-dir-swap' },
  );
});

// Kills: file-swap-unchecked, including dropping either the inode or regular type check.
test.each(["swap", "not-regular"] as const)("rejects file reopen %s", async (variant) => {
  await withInspector(
    async ({ inspect, workspace }) => {
      await writeFile(join(workspace, "target"), "same size");
      if (variant === "swap") await writeFile(join(workspace, "alternate"), "different");
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncReject);
    },
    { workspaceInspectScript: `set -- "$@" inspection-file-${variant}` },
  );
});

// Kills: size-mismatch-unchecked and size-precheck-removed. Reading the empty file would end below the quota.
test.each([
  ["changed", SyncReject],
  ["precheck", SyncQuota],
] as const)("handles inspection size %s", async (variant, error) => {
  await withInspector(
    async ({ inspect, workspace }) => {
      await writeFile(join(workspace, "file"), "");
      expect(await failure(inspect(active()))).toBeInstanceOf(error);
    },
    { workspaceInspectScript: `set -- "$@" inspection-size-${variant}` },
  );
});

// Kills: process-duplicate-path.
test("rejects duplicate paths in successful helper output", async () => {
  await withInspector(
    async ({ inspect }) => {
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncReject);
    },
    {
      workspaceInspectScript: `printf '%s\\n' '{"path":"file","type":"other"}' '{"path":"file","type":"other"}'; exit 0`,
    },
  );
});

// Kills: hashing unrequested or size-mismatched files, or omitting the digest of a matching file.
test("charges only wanted files with the matching size", async () => {
  await withInspector(async ({ inspect, workspace }) => {
    for (const name of ["generated", "resized"]) {
      const path = join(workspace, name);
      await writeFile(path, "");
      await truncate(path, 512 * 1024 * 1024 + 1);
    }
    await writeFile(join(workspace, "wanted"), "data");
    const entries = await inspect(active(), [
      { path: "resized", size: 4 },
      { path: "wanted", size: 4 },
    ]);
    expect(entries).toHaveLength(3);
    expect(entries.find(({ path }) => path === "generated")).toEqual({
      path: "generated",
      type: "other",
    });
    expect(entries.find(({ path }) => path === "resized")).toEqual({
      path: "resized",
      type: "other",
    });
    expect(entries.find(({ path }) => path === "wanted")).toMatchObject({
      type: "file",
      sha256: createHash("sha256").update("data").digest("hex"),
    });
  });
});

// Kills: dropping the threshold flush or the final partial batch when writing NDJSON.
test("returns complete inspection records across the output buffer boundary", async () => {
  await withInspector(async ({ inspect, workspace }) => {
    const names = Array.from({ length: 400 }, (_, i) => `${String(i)}-${"x".repeat(200)}`);
    for (const name of names) await writeFile(join(workspace, name), "");
    expect((await inspect(active(), [])).map(({ path }) => path).sort()).toEqual(names.sort());
  });
});

async function stickyPlan(protectedName?: string): Promise<void> {
  const state = await harness({ workspaceSync: true });
  const workspaceRoot = join(state.root, "workspaces", "sticky");
  const stale = join(workspaceRoot, "stale");
  let id = 0;
  const runtime = new LeaseRuntime({
    backend: state.backend,
    leaseId: "sticky",
    workspaceRoot,
    kind: "check",
    limits,
    leaseState: (): LeaseState => ({ state: "active", expiresAt: 1000 }),
    now: (): number => 0,
    nextId: (): string => `plan-${String(++id)}`,
    workspace: { origin: "restored", manifest: [], ready: false },
    publish: (): ReturnType<WorkspacePublisher> => Promise.resolve({ commit: (): boolean => true }),
    allowedEnv: new Set(),
    isCredentialValue: (): boolean => false,
  });
  try {
    await mkdir(join(stale, "nested"), { recursive: true });
    await writeFile(join(stale, "nested", "file"), "content");
    await writeFile(join(stale, "nested", "literal\\name"), "content");
    const outside = join(state.root, "outside");
    await writeFile(outside, "sentinel");
    await symlink(outside, join(stale, "link"));
    if (protectedName !== undefined) await mkdir(join(stale, "nested", protectedName));
    await chmod(stale, 0o1755);
    expect(await runtime.start()).toMatchObject({ ok: true });
    expect(await runtime.syncPlan([])).toMatchObject({
      ok: true,
      reply: { need: [], remove: ["stale"] },
    });
    const apply = await runtime.syncApply({ planId: "plan-1", entries: [], bytes: 1024 });
    expect(apply).toMatchObject({ ok: true });
    expect(await failure(lstat(stale))).toMatchObject({ code: "ENOENT" });
    expect(runtime.isReady()).toBe(true);
    expect(await readFile(outside, "utf8")).toBe("sentinel");
  } finally {
    await runtime.terminate("released");
    await cleanup(state.root);
  }
}

// Kills: descending into a stale sticky directory, using flat removal, or following a stale symlink.
test("plans one sticky-directory removal and applies it recursively", async () => {
  await stickyPlan();
});

// Kills: refusing or silently keeping a protected descendant during recursive source removal.
test.each(["NoDe_MoDuLeS", ".GIT"])("removes a nested protected %s during apply", async (name) => {
  await stickyPlan(name);
});

// Kills: recursing into a same-device directory on a different mount during apply.
test("recursive removal rejects a nested mount without touching its content", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const foreign = join(workspace, "stale", "foreign");
      await mkdir(foreign, { recursive: true });
      const sentinel = join(foreign, "sentinel");
      await writeFile(sentinel, "mounted");
      expect(await failure(applier.removeEntries(["stale"]))).toBeInstanceOf(SyncReject);
      expect(await readFile(sentinel, "utf8")).toBe("mounted");
    },
    { workspaceHelperScript: 'set -- "$@" removal-mount' },
  );
});

// Kills: removal-depth-unbounded, refusing a subtree nested past the directories held open at once,
// or removing anything beside the subtree.
test("removes a sticky subtree of any depth with a bounded number of open directories", async () => {
  const removesDeepSubtree: Parameters<typeof withInspector>[0] = async ({
    applier,
    inspect,
    root,
    workspace,
  }) => {
    const stale = join(workspace, "stale");
    const leaf = join(stale, ...Array<string>(300).fill("d"), "leaf");
    const outside = join(root, "outside");
    const sibling = join(workspace, "sibling");
    const mountPoint = join(workspace, "node_modules");
    await mkdir(dirname(leaf), { recursive: true });
    await mkdir(mountPoint);
    await chmod(stale, 0o1755);
    await writeFile(leaf, "retained");
    await writeFile(outside, "outside");
    await writeFile(sibling, "sibling");
    const entries = await inspect(active(), []);
    expect(entries.find(({ path }) => path === "stale")).toMatchObject({
      type: "directory",
      mode: 0o1755,
    });
    expect(entries.some(({ path }) => path.startsWith("stale/"))).toBe(false);
    await applier.removeEntries(["stale"]);
    expect((await readdir(workspace)).sort()).toEqual(["node_modules", "sibling"]);
    expect(await readFile(sibling, "utf8")).toBe("sibling");
    expect(await readFile(outside, "utf8")).toBe("outside");
    expect(await readdir(mountPoint)).toEqual([]);
    const counts: unknown = JSON.parse(
      await readFile(join(dirname(workspace), "removal-directories"), "utf8"),
    );
    // 256 levels of the subtree, and the directories that lead to it.
    expect(counts).toMatchObject({ peak: 258 });
  };
  await withInspector(removesDeepSubtree, {
    workspaceHelperScript: 'set -- "$@" removal-count',
  });
});

// Kills: threshold-flush-dropped.
test("flushes full NDJSON chunks before emitting the final partial chunk", async () => {
  await withInspector(
    async ({ inspect, workspace }) => {
      const names = Array.from({ length: 400 }, (_, i) => `${String(i)}-${"x".repeat(200)}`);
      for (const name of names) await writeFile(join(workspace, name), "");
      expect(await inspect(active(), [])).toHaveLength(names.length);
      const trace = await readFile(join(dirname(workspace), "inspection-writes"), "utf8");
      const sizes = trace.trim().split("\n").map(Number);
      const chunkBytes = 64 * 1024;
      expect(sizes.length).toBeGreaterThanOrEqual(2);
      for (const size of sizes.slice(0, -1)) {
        expect(size).toBeGreaterThanOrEqual(chunkBytes);
        expect(size).toBeLessThan(chunkBytes + 300);
      }
      expect(sizes.at(-1)).toBeLessThan(chunkBytes);
    },
    { workspaceInspectScript: 'set -- "$@" inspection-output-trace' },
  );
});

// Kills: setuid-descends.
test("emits a setuid-only directory without emitting its child", async () => {
  await withInspector(
    async ({ inspect, workspace }) => {
      const stale = join(workspace, "stale");
      await mkdir(stale);
      await chmod(stale, 0o755);
      await writeFile(join(stale, "child"), "content");
      expect(await inspect(active(), [])).toEqual([
        expect.objectContaining({ path: "stale", type: "directory", mode: 0o4755 }),
      ]);
    },
    { workspaceInspectScript: 'set -- "$@" inspection-setuid' },
  );
});

// Kills: post-open-wanted-recheck.
test("reports other when the opened size stops matching the wanted hint", async () => {
  await withInspector(
    async ({ inspect, workspace }) => {
      await writeFile(join(workspace, "target"), "data");
      expect(await inspect(active(), [{ path: "target", size: 4 }])).toEqual([
        { path: "target", type: "other" },
      ]);
    },
    { workspaceInspectScript: 'set -- "$@" inspection-size-precheck' },
  );
});

// Kills: removal-dev-check.
test("rejects recursive removal on a different device with the same mount ID", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const foreign = join(workspace, "foreign");
      const file = join(foreign, "file");
      await mkdir(foreign);
      await writeFile(file, "retained");
      expect(await failure(applier.removeEntries(["foreign"]))).toBeInstanceOf(SyncReject);
      expect(await readFile(file, "utf8")).toBe("retained");
    },
    { workspaceHelperScript: 'set -- "$@" removal-device' },
  );
});

// Kills: skipping the same-mount device check inside a protected-named subtree during recursive removal.
test("rejects recursive removal on a different device below a protected name", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const foreign = join(workspace, "stale", "node_modules", "foreign");
      const file = join(foreign, "file");
      await mkdir(foreign, { recursive: true });
      await writeFile(file, "retained");
      expect(await failure(applier.removeEntries(["stale"]))).toBeInstanceOf(SyncReject);
      expect(await readFile(file, "utf8")).toBe("retained");
    },
    { workspaceHelperScript: 'set -- "$@" removal-device' },
  );
});

// Kills: parent-mount-unchecked.
test("rejects removal with a parent on a same-device foreign mount", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const foreign = join(workspace, "foreign");
      const file = join(foreign, "file");
      await mkdir(foreign);
      await writeFile(file, "retained");
      expect(await failure(applier.removeEntries(["foreign/file"]))).toBeInstanceOf(SyncReject);
      expect(await readFile(file, "utf8")).toBe("retained");
    },
    { workspaceHelperScript: 'set -- "$@" removal-mount' },
  );
});

// Kills: removal-cap-dropped.
test("leaves entries intact when a directory exceeds the remaining removal budget", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      for (const [dir, names] of [
        ["z-first", ["a"]],
        ["stale", ["a", "b"]],
      ] as const) {
        await mkdir(join(workspace, dir));
        for (const name of names) await writeFile(join(workspace, dir, name), name);
      }
      expect(await failure(applier.removeEntries(["z-first", "stale"]))).toBeInstanceOf(SyncQuota);
      expect(await failure(lstat(join(workspace, "z-first")))).toMatchObject({ code: "ENOENT" });
      expect((await readdir(join(workspace, "stale"))).sort()).toEqual(["a", "b"]);
    },
    { workspaceHelperScript: 'set -- "$@" removal-cap' },
  );
});

// Kills: reopening the path to every entry of a planned subtree, which opens a number of directories
// quadratic in its depth.
test("removes a planned subtree with a number of opens linear in its depth", async () => {
  await withInspector(
    async ({ applier, inspect, workspace }) => {
      const levels = 60;
      const deepest = join(workspace, ...Array<string>(levels).fill("d"));
      await mkdir(deepest, { recursive: true });
      await writeFile(join(deepest, "file"), "x");
      const paths = (await inspect(active(), [])).map(({ path }) => path);
      expect(paths).toHaveLength(levels + 1);
      await applier.removeEntries(paths);
      expect(await readdir(workspace)).toEqual([]);
      const counts = JSON.parse(
        await readFile(join(dirname(workspace), "removal-directories"), "utf8"),
      ) as { opened: number };
      expect(counts.opened).toBeLessThan(2 * levels);
    },
    { workspaceHelperScript: 'set -- "$@" removal-count' },
  );
});

// Kills: counting the planned entries of a removed directory against the budget of unplanned ones.
test("planned entries inside a removed directory leave the removal budget alone", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const names = ["a", "b", "c"];
      await mkdir(join(workspace, "stale"));
      for (const name of names) await writeFile(join(workspace, "stale", name), name);
      await applier.removeEntries(["stale", ...names.map((name) => `stale/${name}`)]);
      expect(await readdir(workspace)).toEqual([]);
    },
    { workspaceHelperScript: 'set -- "$@" removal-cap' },
  );
});

// Kills: opendir-not-closed.
test("closes every directory stream before recursing", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const nested = join(workspace, "stale", "nested");
      await mkdir(nested, { recursive: true });
      await writeFile(join(nested, "file"), "stale");
      await applier.removeEntries(["stale"]);
      expect(await failure(lstat(nested))).toMatchObject({ code: "ENOENT" });
      const trace = await readFile(join(dirname(workspace), "removal-streams"), "utf8");
      expect(
        trace
          .trim()
          .split("\n")
          .filter((event) => !event.startsWith("read ")),
      ).toEqual(["open 1", "close 1", "open 2", "close 2"]);
    },
    { workspaceHelperScript: 'set -- "$@" removal-trace' },
  );
});

// Kills: removal-entry-check-dropped.
test("stops before unlinking the next child when removal input closes", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const stale = join(workspace, "stale");
      await mkdir(stale);
      for (const name of ["a", "b", "c"]) await writeFile(join(stale, name), name);
      expect(await failure(applier.removeEntries(["stale"]))).toBeInstanceOf(SyncLeaseInvalid);
      const remaining = await readdir(stale);
      expect(remaining).toHaveLength(2);
      for (const name of remaining) expect(await readFile(join(stale, name), "utf8")).toBe(name);
    },
    { workspaceHelperScript: 'set -- "$@" removal-cancel-now' },
  );
});

// Kills: removal-dirent-check-dropped.
test("stops reading siblings when removal input closes during a directory scan", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const first = join(workspace, "z-first");
      const stale = join(workspace, "stale");
      await writeFile(first, "removed");
      await mkdir(stale);
      for (const name of ["a", "b"]) await writeFile(join(stale, name), name);
      expect(await failure(applier.removeEntries(["z-first", "stale"]))).toBeInstanceOf(
        SyncLeaseInvalid,
      );
      expect(await failure(lstat(first))).toMatchObject({ code: "ENOENT" });
      expect((await readdir(stale)).sort()).toEqual(["a", "b"]);
      expect(await readFile(join(dirname(workspace), "removal-streams"), "utf8")).toBe(
        "open 1\nread 1\nclose 1\n",
      );
    },
    { workspaceHelperScript: 'set -- "$@" removal-cancel-dirent' },
  );
});

// Kills: removal-final-check-dropped.
test("leaves the emptied directory in place when its last unlink closes removal input", async () => {
  await withInspector(
    async ({ applier, workspace }) => {
      const stale = join(workspace, "stale");
      const later = join(workspace, "later");
      await mkdir(stale);
      await writeFile(join(stale, "child"), "removed");
      await writeFile(later, "retained");
      expect(await failure(applier.removeEntries(["stale", "later"]))).toBeInstanceOf(
        SyncLeaseInvalid,
      );
      expect(await readdir(stale)).toEqual([]);
      expect(await readFile(later, "utf8")).toBe("retained");
    },
    { workspaceHelperScript: 'set -- "$@" removal-cancel-now' },
  );
});

// Kills: inspection-timeout-unvalidated.
test.each([0, -1, 1.5])("rejects an inspection timeout of %s at construction", async (timeout) => {
  expect(
    await failure(
      harness({ workspaceInspectionTimeoutMs: timeout }).then(async ({ root }) => {
        await cleanup(root);
      }),
    ),
  ).toMatchObject({ message: "workspace inspection deadline must be a positive integer" });
});
