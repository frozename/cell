import { SyncQuota, SyncReject, SyncUnavailable } from "@cell/executor";
import { expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { barrierForKernel, kernelReportsSyncfsErrors } from "#linux-workspace-barrier";
import { filesystemFailure } from "#linux-workspace-fs";
import {
  batchExit,
  frameLength,
  maxBatchEntries,
  maxHeaderBytes,
  publicationPermitByte,
} from "#linux-workspace-protocol";
import { type TreeCommand, workspaceTreeAction } from "#linux-workspace-tree";

import { failure } from "./harness.js";
import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

function batchFrame(header: unknown, ...rest: Uint8Array[]): Uint8Array {
  const text = Buffer.from(JSON.stringify(header));
  return Buffer.concat([frameLength(text.length), text, ...rest]);
}

async function rawWorker(workspace: string, frame: Uint8Array, mode = ""): Promise<number> {
  const bun = Bun.argv[0];
  if (bun === undefined) throw new Error("missing Bun executable");
  const script = fileURLToPath(new URL("./workspace-helper-fixture.ts", import.meta.url));
  return await Bun.spawn({
    cmd: [
      bun,
      "--no-env-file",
      script,
      mode === "" ? "apply" : "publish",
      workspace,
      "a".repeat(64),
      mode,
    ],
    stdin:
      mode === ""
        ? frame
        : new ReadableStream<Uint8Array>({
            start(controller): void {
              controller.enqueue(frame);
            },
          }),
    env: {},
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
}

async function tempWorkspace(
  work: (parent: string, workspace: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cell-workspace-helper-"));
  const parent = await realpath(root);
  const workspace = join(parent, "lease");
  try {
    await mkdir(workspace);
    await work(parent, workspace);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

const metadata = { path: "new", type: "file", size: 3, mode: 0o600, mtime: 1000 };

// Kills: trusting the parent's validation, the aggregate byte count, or array ordering at the helper boundary.
test("the worker rejects invalid schema, duplicate paths and mismatched entry frames before mutation", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await writeFile(join(workspace, "old"), "untouched");
    for (const frame of [
      batchFrame({
        remove: ["old"],
        install: [{ ...metadata, mode: 0o1000 }],
        bytes: 3,
        managedViews: [],
      }),
      batchFrame({ remove: ["old", "old"], install: [], bytes: 0, managedViews: [] }),
      batchFrame({ remove: [], install: [metadata], bytes: 4, managedViews: [] }),
      batchFrame(
        { remove: ["old"], install: [metadata], bytes: 3, managedViews: [] },
        frameLength(3),
        Buffer.from("new"),
        frameLength(2),
        Uint8Array.of(10, 11, 12, publicationPermitByte),
      ),
      batchFrame(
        { remove: ["old"], install: [metadata], bytes: 3, managedViews: [] },
        frameLength(3),
        Buffer.from("bad"),
        Uint8Array.of(publicationPermitByte),
      ),
    ]) {
      expect(await rawWorker(workspace, frame)).toBe(batchExit.reject);
      expect(await readdir(workspace)).toEqual(["old"]);
      expect(await readdir(join(parent, ".stage")).catch(() => [])).toEqual([]);
    }
  });
});

// Kills: accepting a header size or entry count above the worker's caps.
test("the worker caps header length before reading and refuses an excessive entry count", async () => {
  await tempWorkspace(async (_parent, workspace) => {
    expect(await rawWorker(workspace, frameLength(maxHeaderBytes + 1))).toBe(batchExit.reject);
    const remove = Array.from({ length: maxBatchEntries + 1 }, (_, i) => `file-${String(i)}`);
    expect(
      await rawWorker(workspace, batchFrame({ remove, install: [], bytes: 0, managedViews: [] })),
    ).toBe(batchExit.reject);
  });
});

// Kills: accepting a wrong publication byte or proceeding on staging EOF.
test("removal requires an explicit publication permit before touching the workspace", async () => {
  await tempWorkspace(async (_parent, workspace) => {
    await writeFile(join(workspace, "old"), "");
    const header = { remove: ["old"], install: [], bytes: 0, managedViews: [] };
    expect(await rawWorker(workspace, batchFrame(header, Uint8Array.of(255)))).toBe(
      batchExit.reject,
    );
    expect(await rawWorker(workspace, batchFrame(header))).toBe(batchExit.cancelled);
    expect(await readdir(workspace)).toEqual(["old"]);
  });
});

// Kills: treating operational filesystem failures as bad sync input or an agreed quota refusal.
test("operational errnos map to unavailable and carry an errno diagnostic", () => {
  for (const name of ["EIO", "EMFILE", "ENFILE", "EACCES", "EROFS", "EXDEV", "ENOSPC"] as const) {
    expect(() => {
      filesystemFailure(constants.errno[name]);
    }).toThrow(SyncUnavailable);
    expect(() => {
      filesystemFailure(constants.errno[name]);
    }).toThrow(name);
  }
  expect(() => {
    filesystemFailure(constants.errno.ENOTDIR);
  }).toThrow(SyncReject);
});

// Kills: changing the worker's cwd or creating staging during the storage preflight.
test("filesystem storage preflight checks quota without changing cwd or staging", async () => {
  await tempWorkspace(async (parent, workspace) => {
    const fs = portableWorkspaceFilesystem();
    const original = await realpath(".");
    const opened = fs.openWorkspace(workspace);
    try {
      await fs.preflight(opened, { bytes: 0, entries: 0 });
      expect(
        await failure(fs.preflight(opened, { bytes: Number.MAX_SAFE_INTEGER, entries: 0 })),
      ).toBeInstanceOf(SyncQuota);
      expect(await realpath(".")).toBe(original);
      expect(await readdir(parent)).toEqual(["lease"]);
    } finally {
      fs.closeFd(opened.workspaceFd);
      fs.closeFd(opened.parentFd);
    }
  });
});

// Kills: running byte or inode preflight before a removal-only publication.
test("removal succeeds when the free inode and block counts are zero", async () => {
  await tempWorkspace(async (_parent, workspace) => {
    await writeFile(join(workspace, "old"), "old");
    const frame = batchFrame(
      { remove: ["old"], install: [], bytes: 0, managedViews: [] },
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "zero-space")).toBe(0);
    expect(await readdir(workspace)).toEqual([]);
  });
});

// Kills: reporting publication success without a staging barrier and a directory sync, or syncing the root once for its removal and again for its rename.
test("barrier and directory syncs precede successful worker exit", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await writeFile(join(workspace, "old"), "old");
    const frame = batchFrame(
      { remove: ["old"], install: [metadata], bytes: 3, managedViews: [] },
      frameLength(3),
      Buffer.from("new"),
      frameLength(3),
      Buffer.from("abc"),
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "trace")).toBe(0);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "barrier",
      "directory",
    ]);
    expect(await readdir(workspace)).toEqual(["new"]);
  });
});

// Kills: removing the helper's safe-ID check before opening a child directory.
test("the helper rejects reserved and escaping tree IDs before any filesystem access", async () => {
  const fs = portableWorkspaceFilesystem();
  const opened: (string | Buffer)[] = [];
  const commands: string[][] = [];
  fs.childDirectory = (_fd, name): undefined => {
    opened.push(name);
    return undefined;
  };
  for (const id of [".stage", "../x"]) {
    expect(
      await failure(
        workspaceTreeAction(fs, 1, "/", "measure-tree", id, (argv): ReturnType<TreeCommand> => {
          commands.push(argv);
          return Promise.resolve({ code: 0, stdout: "" });
        }),
      ),
    ).toBeInstanceOf(SyncReject);
  }
  expect(opened).toEqual([]);
  expect(commands).toEqual([]);
});

// Kills: dropping the helper's device check before entering or traversing the tree.
test("the helper rejects a tree on a different device without invoking any tree command", async () => {
  const fs = portableWorkspaceFilesystem();
  const devices = new Map([
    [1, 17],
    [2, 29],
  ]);
  const commands: string[][] = [];
  const closed: number[] = [];
  fs.childDirectory = (): number => 2;
  fs.assertSameDevice = (parent, workspace): Promise<void> =>
    devices.get(parent) === devices.get(workspace)
      ? Promise.resolve()
      : Promise.reject(new SyncReject());
  fs.closeFd = (fd): void => {
    closed.push(fd);
  };
  fs.enterDirectory = (): void => undefined;
  expect(
    await failure(
      workspaceTreeAction(fs, 1, "/", "measure-tree", "lease", (argv): ReturnType<TreeCommand> => {
        commands.push(argv);
        return Promise.resolve({ code: 0, stdout: "" });
      }),
    ),
  ).toBeInstanceOf(SyncReject);
  expect(commands).toEqual([]);
  expect(closed).toEqual([2]);
});

// Kills: one shared parent sync being skipped or duplicated, or a per-file fsync returning, for adjacent root installs.
test("adjacent root installs use one barrier, then sync the shared parent once", async () => {
  await tempWorkspace(async (parent, workspace) => {
    const second = { ...metadata, path: "two" };
    const frame = batchFrame(
      { remove: [], install: [metadata, second], bytes: 6, managedViews: [] },
      frameLength(3),
      Buffer.from("new"),
      frameLength(3),
      Buffer.from("new"),
      frameLength(3),
      Buffer.from("two"),
      frameLength(3),
      Buffer.from("two"),
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "trace")).toBe(0);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "barrier",
      "directory",
    ]);
    expect((await readdir(workspace)).sort()).toEqual(["new", "two"]);
    expect(await readFile(join(workspace, "new"), "utf8")).toBe("new");
    expect(await readFile(join(workspace, "two"), "utf8")).toBe("two");
  });
});

// Kills: skipping the parent flush, or the barrier, when the second rename fails after the first install.
test("a failed second rename rejects the install but still syncs the first parent", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await mkdir(join(workspace, "two"));
    const second = { ...metadata, path: "two" };
    const frame = batchFrame(
      { remove: [], install: [metadata, second], bytes: 6, managedViews: [] },
      frameLength(3),
      Buffer.from("new"),
      frameLength(3),
      Buffer.from("new"),
      frameLength(3),
      Buffer.from("two"),
      frameLength(3),
      Buffer.from("two"),
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "trace")).not.toBe(0);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "barrier",
      "directory",
    ]);
    expect(await readFile(join(workspace, "new"), "utf8")).toBe("new");
  });
});

// Kills: reinstating the recursive-removal rejection of a nested node_modules or .git child.
test("a requested removal deletes nested dependency and VCS directories", async () => {
  await tempWorkspace(async (_parent, workspace) => {
    await mkdir(join(workspace, "src", "node_modules", "x"), { recursive: true });
    await writeFile(join(workspace, "src", "node_modules", "x", "index.js"), "x");
    await mkdir(join(workspace, "src", ".git"), { recursive: true });
    await writeFile(join(workspace, "src", ".git", "HEAD"), "ref");
    const frame = batchFrame(
      { remove: ["src"], install: [], bytes: 0, managedViews: [] },
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "hold-open")).toBe(0);
    expect(await readdir(workspace)).toEqual([]);
  });
});

// Kills: dropping the managed-view equality or ancestor precheck before the first removal.
test.each(["packages/a", "packages"] as const)(
  "rejects a requested removal of %s while it covers a managed view",
  async (path) => {
    await tempWorkspace(async (_parent, workspace) => {
      const member = join(workspace, "packages", "a");
      await mkdir(join(member, "node_modules"), { recursive: true });
      await writeFile(join(member, "node_modules", "sentinel"), "mounted");
      await writeFile(join(member, "file"), "kept");
      const frame = batchFrame(
        { remove: [path], install: [], bytes: 0, managedViews: ["packages/a"] },
        Uint8Array.of(publicationPermitByte),
      );
      expect(await rawWorker(workspace, frame)).toBe(batchExit.reject);
      expect(await readFile(join(member, "node_modules", "sentinel"), "utf8")).toBe("mounted");
      expect(await readFile(join(member, "file"), "utf8")).toBe("kept");
    });
  },
);

// Kills: extending the managed-view guard to directories outside every managed view.
test("removal outside every managed view still deletes a nested node_modules", async () => {
  await tempWorkspace(async (_parent, workspace) => {
    await mkdir(join(workspace, "tools", "node_modules", "dep"), { recursive: true });
    await writeFile(join(workspace, "tools", "node_modules", "dep", "index.js"), "dep");
    const frame = batchFrame(
      { remove: ["tools"], install: [], bytes: 0, managedViews: ["packages/a"] },
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "hold-open")).toBe(0);
    expect(await readdir(workspace)).toEqual([]);
  });
});

// Kills: following a symlinked node_modules during recursive removal.
test("removal unlinks a symlinked node_modules without touching its target", async () => {
  await tempWorkspace(async (parent, workspace) => {
    const outside = join(parent, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "sentinel"), "outside");
    await mkdir(join(workspace, "src"));
    await symlink(outside, join(workspace, "src", "node_modules"));
    const frame = batchFrame(
      { remove: ["src"], install: [], bytes: 0, managedViews: [] },
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "hold-open")).toBe(0);
    expect(await readdir(workspace)).toEqual([]);
    expect((await lstat(outside)).isDirectory()).toBe(true);
    expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("outside");
  });
});

// Kills: trusting a missing, malformed or out-of-workspace managedViews list at the helper boundary.
test.each([
  ["missing key", { remove: ["old"], install: [], bytes: 0 }],
  ["non-array", { remove: ["old"], install: [], bytes: 0, managedViews: "a" }],
  ["non-string entry", { remove: ["old"], install: [], bytes: 0, managedViews: [1] }],
  ["absolute", { remove: ["old"], install: [], bytes: 0, managedViews: ["/abs"] }],
  ["escaping", { remove: ["old"], install: [], bytes: 0, managedViews: ["../x"] }],
  ["interior dotdot", { remove: ["old"], install: [], bytes: 0, managedViews: ["a/../b"] }],
  ["empty segment", { remove: ["old"], install: [], bytes: 0, managedViews: ["a//b"] }],
  ["empty path", { remove: ["old"], install: [], bytes: 0, managedViews: [""] }],
  ["protected", { remove: ["old"], install: [], bytes: 0, managedViews: ["a/node_modules"] }],
  ["backslash", { remove: ["old"], install: [], bytes: 0, managedViews: ["a\\b"] }],
  ["duplicate", { remove: ["old"], install: [], bytes: 0, managedViews: ["a", "a"] }],
  [
    "over-bound",
    {
      remove: ["old"],
      install: [],
      bytes: 0,
      managedViews: Array.from({ length: maxBatchEntries + 1 }, (_, i) => `view-${String(i)}`),
    },
  ],
])("rejects %s managedViews without mutating the workspace", async (_label, header) => {
  await tempWorkspace(async (_parent, workspace) => {
    await writeFile(join(workspace, "old"), "untouched");
    expect(await rawWorker(workspace, batchFrame(header))).toBe(batchExit.reject);
    expect(await readFile(join(workspace, "old"), "utf8")).toBe("untouched");
  });
});

function fileEntry(path: string): Record<string, unknown> {
  return { ...metadata, path };
}

function filesFrame(paths: readonly string[], remove: readonly string[] = []): Uint8Array {
  const body = paths.flatMap((path) => [
    frameLength(path.length),
    Buffer.from(path),
    frameLength(3),
    Buffer.from("abc"),
  ]);
  return batchFrame(
    { remove, install: paths.map(fileEntry), bytes: paths.length * 3, managedViews: [] },
    ...body,
    Uint8Array.of(publicationPermitByte),
  );
}

/** A batch installing directory `d` with final mode 000 and the file `inner` below it. */
function restrictedDirectoryFrame(inner: string): Uint8Array {
  const directory = { path: "d", type: "directory", mode: 0, size: 0, mtime: 1000 };
  return batchFrame(
    { remove: [], install: [directory, fileEntry(inner)], bytes: 3, managedViews: [] },
    frameLength(1),
    Buffer.from("d"),
    frameLength(0),
    frameLength(inner.length),
    Buffer.from(inner),
    frameLength(3),
    Buffer.from("abc"),
    Uint8Array.of(publicationPermitByte),
  );
}

// Kills: one directory sync per moved entry, or a per-file fsync, instead of one barrier per batch.
test("a batch spread over three directories syncs at most distinct directories plus two times", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await mkdir(join(workspace, "a"));
    await mkdir(join(workspace, "b"));
    const paths = [
      ...Array.from({ length: 40 }, (_, i) => `root-${String(i)}`),
      ...Array.from({ length: 40 }, (_, i) => `a/f-${String(i)}`),
      ...Array.from({ length: 40 }, (_, i) => `b/f-${String(i)}`),
    ];
    expect(await rawWorker(workspace, filesFrame(paths), "trace")).toBe(0);
    const trace = (await readFile(join(parent, "trace"), "utf8")).trim().split("\n");
    const directories = 3;
    expect(trace.length).toBeLessThanOrEqual(directories + 2);
    expect(trace[0]).toBe("barrier");
    expect(trace.filter((line) => line === "file")).toEqual([]);
    expect(trace.filter((line) => line === "barrier")).toEqual(["barrier"]);
    expect(await readFile(join(workspace, "b", "f-39"), "utf8")).toBe("abc");
  });
});

// Kills: a missing per-file fsync fallback when the host has no syncfs.
test("without syncfs the staged files are fsynced one by one before publication", async () => {
  await tempWorkspace(async (parent, workspace) => {
    const paths = ["one", "two", "three"];
    expect(await rawWorker(workspace, filesFrame(paths), "barrier-unsupported")).toBe(0);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "file",
      "file",
      "file",
      "directory",
    ]);
    expect((await readdir(workspace)).sort()).toEqual(["one", "three", "two"]);
  });
});

// Kills: retrying a failed syncfs through fresh descriptors, which could hide a writeback error.
test("a failed barrier fails the batch before anything is published", async () => {
  await tempWorkspace(async (_parent, workspace) => {
    expect(await rawWorker(workspace, filesFrame(["one", "two"]), "barrier-failed")).not.toBe(0);
    expect(await readdir(workspace)).toEqual([]);
  });
});

// Kills: per-entry syncs returning for a large batch, or a batch that loses entries.
test("a 2,000-file batch reports its sync calls and timing without asserting on time", async () => {
  await tempWorkspace(async (parent, workspace) => {
    const paths = Array.from({ length: 2000 }, (_, i) => `entry-${String(i)}`);
    const started = performance.now();
    expect(await rawWorker(workspace, filesFrame(paths), "trace")).toBe(0);
    const elapsed = Math.round(performance.now() - started);
    const trace = (await readFile(join(parent, "trace"), "utf8")).trim().split("\n");
    console.warn(
      `sync-count: 2000 files, ${String(trace.length)} sync calls (${trace.join(",")}), ${String(elapsed)} ms`,
    );
    expect(trace).toEqual(["barrier", "directory"]);
    expect((await readdir(workspace)).length).toBe(2000);
  });
}, 60_000);

// Kills: using syncfs on a kernel before 5.8 (or an unreadable release), which can hide a writeback error.
test.each([
  ["4.19.0-27-amd64", false],
  ["5.7.19", false],
  ["5.7", false],
  ["5.8.0", true],
  ["5.10.0-8-amd64", true],
  ["5.15.0-generic", true],
  ["6.1.0", true],
  ["10.0.1", true],
  ["5.80", true],
  ["", false],
  ["unknown", false],
  ["5", false],
  ["v6.1.0", false],
])("kernel release %p reports syncfs writeback errors: %p", (release, supported) => {
  expect(kernelReportsSyncfsErrors(release)).toBe(supported);
  expect(barrierForKernel(release) !== undefined).toBe(supported);
});

// Kills: reopening a staged file after its mode is final (a 0200 file cannot be reopened) or fsyncing it before the mode is set.
test("on the per-file path a write-only file is fsynced through its write descriptor with its final mode", async () => {
  await tempWorkspace(async (parent, workspace) => {
    const frame = batchFrame(
      {
        remove: [],
        install: [{ ...metadata, mode: 0o200 }],
        bytes: 3,
        managedViews: [],
      },
      frameLength(3),
      Buffer.from("new"),
      frameLength(3),
      Buffer.from("abc"),
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "barrier-unsupported")).toBe(0);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "file",
      "directory",
    ]);
    expect((await readFile(join(parent, "trace-modes"), "utf8")).trim()).toBe("200");
    expect((await lstat(join(workspace, "new"))).mode & 0o777).toBe(0o200);
  });
});

// Kills: finalising a directory to mode 000 and then reopening it by path to flush it.
test("a directory finalised to 000 is flushed through its open descriptor, once", async () => {
  await tempWorkspace(async (parent, workspace) => {
    expect(await rawWorker(workspace, restrictedDirectoryFrame("d/f"), "unprivileged")).toBe(0);
    // barrier, the workspace root that holds its new name, then the finished directory.
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "barrier",
      "directory",
      "directory",
    ]);
    expect((await lstat(join(workspace, "d"))).mode & 0o777).toBe(0);
    await chmod(join(workspace, "d"), 0o700);
  });
});

// Kills: fsyncing a staged file on the per-file path before its entry mtime is applied, so no fsync covers the visible mtime.
test("on the per-file path a staged file carries its entry mtime when it is fsynced", async () => {
  await tempWorkspace(async (parent, workspace) => {
    expect(await rawWorker(workspace, filesFrame(["one"]), "barrier-unsupported")).toBe(0);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "file",
      "directory",
    ]);
    expect((await readFile(join(parent, "trace-mtimes"), "utf8")).trim()).toBe(
      String(metadata.mtime),
    );
    expect((await lstat(join(workspace, "one"))).mtimeMs).toBe(metadata.mtime);
  });
});

// Kills: reopening a dirty unchanged directory by path after an ancestor in the batch was finalised to 000.
test("an unchanged directory under one finalised to 000 is flushed before that mode is applied", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await mkdir(join(workspace, "d", "sub"), { recursive: true });
    try {
      expect(await rawWorker(workspace, restrictedDirectoryFrame("d/sub/f"), "unprivileged")).toBe(
        0,
      );
      // barrier, the unchanged d/sub that holds the new name, then d through its descriptor.
      expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
        "barrier",
        "directory",
        "directory",
      ]);
      expect((await lstat(join(workspace, "d"))).mode & 0o777).toBe(0);
    } finally {
      await chmod(join(workspace, "d"), 0o700);
    }
    expect(await readFile(join(workspace, "d", "sub", "f"), "utf8")).toBe("abc");
  });
});

// Kills: publishing when the staging directory is on another mount than the workspace root, which fails with EXDEV after durable changes.
test("a staging directory on another mount is refused before anything is made durable", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await writeFile(join(workspace, "old"), "untouched");
    const frame = batchFrame(
      { remove: ["old"], install: [metadata], bytes: 3, managedViews: [] },
      frameLength(3),
      Buffer.from("new"),
      frameLength(3),
      Buffer.from("abc"),
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "mount-mismatch")).not.toBe(0);
    expect(await Bun.file(join(parent, "trace")).exists()).toBe(false);
    expect(await readdir(workspace)).toEqual(["old"]);
    expect(await readFile(join(workspace, "old"), "utf8")).toBe("untouched");
    expect(await readdir(parent)).not.toContain(`${"a".repeat(64)}.publish`);
  });
});

// Kills: flushing a directory once for its removals and again for its renames, instead of once per batch.
test("a batch removing and installing in three directories flushes each directory once", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await mkdir(join(workspace, "a"));
    await mkdir(join(workspace, "b"));
    const old = ["old", "a/old", "b/old"];
    for (const path of old) await writeFile(join(workspace, path), "old");
    const frame = filesFrame(["new", "a/new", "b/new"], old);
    expect(await rawWorker(workspace, frame, "trace")).toBe(0);
    const trace = (await readFile(join(parent, "trace"), "utf8")).trim().split("\n");
    const directories = 3;
    expect(trace.length).toBeLessThanOrEqual(directories + 2);
    expect(trace).toEqual(["barrier", "directory", "directory", "directory"]);
    expect((await readdir(workspace)).sort()).toEqual(["a", "b", "new"]);
    expect(await readdir(join(workspace, "a"))).toEqual(["new"]);
    expect(await readdir(join(workspace, "b"))).toEqual(["new"]);
  });
});

// Kills: flushing by path a removal parent that a later removal took away, here reinstalled as a file.
test("a removed directory reinstalled as a file is not flushed as a directory", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await mkdir(join(workspace, "a"));
    await writeFile(join(workspace, "a", "x"), "old");
    expect(await rawWorker(workspace, filesFrame(["a"], ["a/x", "a"]), "trace")).toBe(0);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "barrier",
      "directory",
    ]);
    expect(await readFile(join(workspace, "a"), "utf8")).toBe("abc");
  });
});

// Kills: closing a directory's only descriptor without flushing it when the batch stops between its final mode and its fsync.
test("a directory cancelled after taking mode 000 is still flushed through its open descriptor", async () => {
  await tempWorkspace(async (parent, workspace) => {
    try {
      expect(await rawWorker(workspace, restrictedDirectoryFrame("d/f"), "mode-cancel")).toBe(
        batchExit.cancelled,
      );
      // barrier, the workspace root that holds the new name d, then d itself.
      expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
        "barrier",
        "directory",
        "directory",
      ]);
      expect((await lstat(join(workspace, "d"))).mode & 0o777).toBe(0);
    } finally {
      await chmod(join(workspace, "d"), 0o700);
    }
    expect(await readFile(join(workspace, "d", "f"), "utf8")).toBe("abc");
  });
});

// Kills: stopping the failure-path flush at the first directory that cannot be reopened, which skips the rest.
test("a failed batch still flushes the root after a removed directory it cannot reopen", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await mkdir(join(workspace, "a"));
    await writeFile(join(workspace, "a", "x"), "old");
    // a/x leaves a dirty, removing a dirties the root, and a is then a file; missing/f fails.
    const frame = filesFrame(["a", "missing/f"], ["a/x", "a"]);
    expect(await rawWorker(workspace, frame, "trace")).toBe(batchExit.reject);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "barrier",
      "directory",
    ]);
    expect(await readFile(join(workspace, "a"), "utf8")).toBe("abc");
  });
});
