import { SyncQuota, SyncReject, SyncUnavailable } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
      batchFrame({ remove: ["old"], install: [{ ...metadata, mode: 0o1000 }], bytes: 3 }),
      batchFrame({ remove: ["old", "old"], install: [], bytes: 0 }),
      batchFrame({ remove: [], install: [metadata], bytes: 4 }),
      batchFrame(
        { remove: ["old"], install: [metadata], bytes: 3 },
        frameLength(3),
        Buffer.from("new"),
        frameLength(2),
        Uint8Array.of(10, 11, 12, publicationPermitByte),
      ),
      batchFrame(
        { remove: ["old"], install: [metadata], bytes: 3 },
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
    expect(await rawWorker(workspace, batchFrame({ remove, install: [], bytes: 0 }))).toBe(
      batchExit.reject,
    );
  });
});

// Kills: accepting a wrong publication byte or proceeding on staging EOF.
test("removal requires an explicit publication permit before touching the workspace", async () => {
  await tempWorkspace(async (_parent, workspace) => {
    await writeFile(join(workspace, "old"), "");
    const header = { remove: ["old"], install: [], bytes: 0 };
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
      { remove: ["old"], install: [], bytes: 0 },
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "zero-space")).toBe(0);
    expect(await readdir(workspace)).toEqual([]);
  });
});

// Kills: reporting publication success without syncing staged files and mutated directories.
test("file and directory syncs precede successful worker exit", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await writeFile(join(workspace, "old"), "old");
    const frame = batchFrame(
      { remove: ["old"], install: [metadata], bytes: 3 },
      frameLength(3),
      Buffer.from("new"),
      frameLength(3),
      Buffer.from("abc"),
      Uint8Array.of(publicationPermitByte),
    );
    expect(await rawWorker(workspace, frame, "trace")).toBe(0);
    expect((await readFile(join(parent, "trace"), "utf8")).trim().split("\n")).toEqual([
      "file",
      "directory",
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

// Kills: one shared parent sync being skipped or duplicated for adjacent root installs.
test("adjacent root installs stage and fsync each file, then sync the shared parent once", async () => {
  await tempWorkspace(async (parent, workspace) => {
    const second = { ...metadata, path: "two" };
    const frame = batchFrame(
      { remove: [], install: [metadata, second], bytes: 6 },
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
      "file",
      "file",
      "directory",
    ]);
    expect((await readdir(workspace)).sort()).toEqual(["new", "two"]);
    expect(await readFile(join(workspace, "new"), "utf8")).toBe("new");
    expect(await readFile(join(workspace, "two"), "utf8")).toBe("two");
  });
});

// Kills: skipping the parent flush when the second rename fails after the first install.
test("a failed second rename rejects the install but still syncs the first parent", async () => {
  await tempWorkspace(async (parent, workspace) => {
    await mkdir(join(workspace, "two"));
    const second = { ...metadata, path: "two" };
    const frame = batchFrame(
      { remove: [], install: [metadata, second], bytes: 6 },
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
      "file",
      "file",
      "directory",
    ]);
    expect(await readFile(join(workspace, "new"), "utf8")).toBe("new");
  });
});
