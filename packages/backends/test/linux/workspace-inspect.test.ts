import {
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  type WorkspaceApplier,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { cleanup, failure, harness, limits } from "./harness.js";

async function withInspector(
  run: (state: {
    workspace: string;
    root: string;
    argvLog: string;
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
      if (inspect === undefined) throw new Error("Linux workspace inspector unavailable");
      await run({ ...state, workspace, inspect });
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
test("returns quota when helper output reaches 32 MiB", async () => {
  await withInspector(
    async ({ inspect }) => {
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncQuota);
    },
    { workspaceInspectScript: "exec /usr/bin/head -c 33554432 /dev/zero" },
  );
});

// Kills: ignoring the staging deadline or treating timeout as malformed output.
test("returns unavailable on a timed-out inspector", async () => {
  await withInspector(
    async ({ inspect }) => {
      expect(await failure(inspect(active()))).toBeInstanceOf(SyncUnavailable);
    },
    { workspaceInspectScript: "exec /bin/sleep 5", workspaceStagingTimeoutMs: 100 },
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
