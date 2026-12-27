// Fake Podman uses the real worker and dirfd operations. On macOS only, supply
// the equivalent Darwin libc ABI and a temp-directory statfs implementation.
import { suffix } from "bun:ffi";
import { appendFileSync, constants, fstatSync, openSync, writeFileSync } from "node:fs";
import {
  appendFile,
  chmod,
  copyFile,
  link,
  readdir,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { FilesystemSyncError } from "#linux-workspace-barrier";
import {
  filesystemFailure,
  linuxWorkspaceFilesystem,
  WorkspaceFilesystem,
} from "#linux-workspace-fs";
import { workspaceHelperMain } from "#linux-workspace-helper";
import { inspectWorkspace } from "#linux-workspace-inspect";
import { runTreeCommand, type TreeCommand } from "#linux-workspace-tree";

const { errno } = osConstants;
const darwinExclusiveRename = { symbol: "renameatx_np", flag: 0x4 }; // RENAME_EXCL

function zeroSpaceFilesystem(): WorkspaceFilesystem {
  const darwin = suffix === "dylib";
  return new WorkspaceFilesystem({
    library: darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
    errnoSymbol: darwin ? "__error" : "__errno_location",
    atCwd: darwin ? -2 : -100,
    atRemoveDir: darwin ? 0x80 : 0x200,
    atNoFollow: darwin ? 0x20 : 0x100,
    linkHandle: darwin ? 0x200000 : 0x200000 | constants.O_NOFOLLOW,
    exclusiveRename: darwin ? darwinExclusiveRename : { symbol: "renameat2", flag: 1 },
    freeSpace: () => Promise.resolve({ bavail: 0n, bsize: 4096n, ffree: 0n }),
  });
}

// "barrier-unsupported" models a kernel older than 5.8: no barrier, so every file is fsynced.
const unsupportedKernel = "5.7.19";

function syncFault(fs: WorkspaceFilesystem, scenario: string | undefined): void {
  if (scenario === "barrier-failed") {
    fs.syncBarrier = (): void => {
      throw new FilesystemSyncError(errno.EIO);
    };
  }
  if (scenario === "mount-mismatch") {
    // The staging directory is on another mount than the workspace root.
    let next = 0;
    fs.mountId = (): Promise<string> => Promise.resolve(String(next++));
  }
}

// A privileged run bypasses directory search and read permission. Refuse the way a helper
// without DAC override is refused, so a test on a 000 directory does not depend on who runs it.
function withoutDacOverride(fs: WorkspaceFilesystem): void {
  const open = fs.childDirectory.bind(fs);
  fs.childDirectory = (parent, name): number | undefined => {
    if ((fstatSync(parent).mode & 0o111) === 0) filesystemFailure(errno.EACCES);
    const fd = open(parent, name);
    if (fd !== undefined && (fstatSync(fd).mode & 0o444) === 0) {
      fs.closeFd(fd);
      filesystemFailure(errno.EACCES);
    }
    return fd;
  };
}

const tracedScenarios = new Set([
  "trace",
  "barrier-unsupported",
  "mount-mismatch",
  "unprivileged",
  "mode-cancel",
]);
const unprivilegedScenarios = new Set(["unprivileged", "mode-cancel"]);

function traceSyncs(fs: WorkspaceFilesystem): void {
  const path = Bun.argv[3];
  if (path === undefined) throw new Error("missing workspace");
  const trace = join(dirname(path), "trace");
  const syncFile = fs.syncFile.bind(fs);
  const syncDirectory = fs.syncDirectory.bind(fs);
  const syncBarrier = fs.syncBarrier.bind(fs);
  fs.syncBarrier = (fd): void => {
    syncBarrier(fd);
    appendFileSync(trace, "barrier\n");
  };
  fs.syncFile = async (fd): Promise<void> => {
    // The metadata the descriptor has when it is fsynced: the final mode and mtime, or
    // the staging 0600 and the time of the last write.
    const info = fstatSync(fd);
    appendFileSync(join(dirname(path), "trace-modes"), `${(info.mode & 0o777).toString(8)}\n`);
    appendFileSync(join(dirname(path), "trace-mtimes"), `${String(info.mtimeMs)}\n`);
    await syncFile(fd);
    await appendFile(trace, "file\n");
  };
  fs.syncDirectory = async (fd): Promise<void> => {
    await syncDirectory(fd);
    await appendFile(trace, "directory\n");
  };
}

function cloneFailure(code: "ENOTSUP" | "EIO"): Error {
  return Object.assign(new Error(`clone refused: ${code}`), { code });
}

// Stand-ins for what a forced clone can do, so each outcome runs on any filesystem. Every attempt
// is recorded beside the workspace.
const cloneScenarios: Record<string, (source: string, name: string) => Promise<void>> = {
  // A filesystem that cannot share extents.
  "clone-unsupported": () => Promise.reject(cloneFailure("ENOTSUP")),
  // A failure that says nothing about the filesystem, part-way through: the target is left.
  "clone-failed": async (_source, name) => {
    await writeFile(name, "f", { flag: "wx" });
    throw cloneFailure("EIO");
  },
  // A filesystem that shares extents: the staged file is a separate file with the same bytes.
  "clone-copies": async (source, name) => {
    await copyFile(source, name, constants.COPYFILE_EXCL);
  },
  // The staged file has the planned size, not the planned bytes.
  "clone-rewritten": async (source, name) => {
    await copyFile(source, name, constants.COPYFILE_EXCL);
    await writeFile(name, "x".repeat((await stat(name)).size));
  },
  // A hard link shares the store's file itself, not only its extents.
  "clone-linked": async (source, name) => {
    await link(source, name);
  },
};

// The clone staged every byte, but the staged file cannot be checked: its stat fails, or the
// descriptor it is checked through cannot be read.
function uncheckableStage(fs: WorkspaceFilesystem, scenario: string): void {
  const open = fs.openRegular.bind(fs);
  const stat = fs.entryStat.bind(fs);
  const close = fs.closeFd.bind(fs);
  let staged: number | undefined;
  fs.openRegular = (parent, name): number => {
    if (scenario === "clone-unstatable") return (staged = open(parent, name));
    fs.enterDirectory(parent);
    return openSync(name, constants.O_WRONLY | constants.O_NOFOLLOW);
  };
  fs.entryStat = async (fd): ReturnType<WorkspaceFilesystem["entryStat"]> => {
    if (fd === staged) throw cloneFailure("EIO");
    return await stat(fd);
  };
  fs.closeFd = (fd): void => {
    if (fd === staged) staged = undefined;
    close(fd);
  };
}

function cloneFault(fs: WorkspaceFilesystem, scenario: string): void {
  const uncheckable = scenario === "clone-unstatable" || scenario === "clone-unreadable";
  if (uncheckable) uncheckableStage(fs, scenario);
  const stage = cloneScenarios[uncheckable ? "clone-copies" : scenario];
  const path = Bun.argv[3];
  if (stage === undefined || path === undefined) return;
  fs.cloneFile = async (source, parentFd, name): Promise<void> => {
    await appendFile(join(dirname(path), "clone-attempts"), `${source}\n`);
    fs.enterDirectory(parentFd);
    await stage(source, name);
  };
}

function instrument(fs: WorkspaceFilesystem, scenario: string | undefined): void {
  syncFault(fs, scenario);
  if (scenario === undefined) return;
  cloneFault(fs, scenario);
  if (unprivilegedScenarios.has(scenario)) withoutDacOverride(fs);
  if (tracedScenarios.has(scenario)) traceSyncs(fs);
}

export function portableWorkspaceFilesystem(): WorkspaceFilesystem {
  if (Bun.argv[5] === "zero-space") return zeroSpaceFilesystem();
  const barrier = Bun.argv[5] !== "barrier-unsupported";
  const fs =
    suffix === "dylib"
      ? new WorkspaceFilesystem({
          library: "/usr/lib/libSystem.B.dylib",
          errnoSymbol: "__error",
          atCwd: -2,
          atRemoveDir: 0x80,
          atNoFollow: 0x20,
          linkHandle: 0x200000, // O_SYMLINK
          exclusiveRename: darwinExclusiveRename,
          // Darwin has no syncfs; this stands in so the barrier path is counted, not made durable.
          ...(barrier ? { syncFilesystem: (): void => undefined } : {}),
          freeSpace: async (
            _parentFd,
            path,
          ): Promise<{ bavail: bigint; bsize: bigint; ffree: bigint }> =>
            await statfs(path, { bigint: true }),
        })
      : linuxWorkspaceFilesystem(barrier ? undefined : unsupportedKernel);
  const scenario = Bun.argv[5];
  if (scenario === "removal-mount" || scenario === "removal-device") {
    const open = fs.childDirectory.bind(fs);
    let foreign: number | undefined;
    fs.childDirectory = (parent, name): number | undefined => {
      const fd = open(parent, name);
      if (name.toString() === "foreign") foreign = fd;
      return fd;
    };
    fs.mountId = (fd): Promise<string> =>
      Promise.resolve(scenario === "removal-mount" && fd === foreign ? "foreign" : "root");
    if (scenario === "removal-device") {
      const stat = fs.entryStat.bind(fs);
      fs.entryStat = async (fd): ReturnType<WorkspaceFilesystem["entryStat"]> => {
        const info = await stat(fd);
        if (fd === foreign) info.dev += 1n;
        return info;
      };
    }
  }
  instrument(fs, scenario);
  return fs;
}

// The real helper owns its user namespace, so directory permissions do not stop it. Whether rm
// removes an empty directory its caller cannot read depends on the system, so grant access first.
async function grantAccess(directory: string): Promise<void> {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await grantAccess(join(directory, entry.name));
}

const portableTreeCommand: TreeCommand = async (argv, onLine) => {
  const parent = Bun.argv[3];
  const measuring = argv[0] === "/usr/bin/find";
  const leaf = measuring ? argv[2]?.slice(2) : argv.at(-1);
  if (parent === undefined || leaf === undefined) throw new Error("missing workspace tree");
  if (argv[0] === "/bin/cat" && leaf === "/proc/self/mountinfo") {
    const mountinfo = Bun.file(join(dirname(parent), "tree-mountinfo"));
    return {
      code: 0,
      stdout: (await mountinfo.exists())
        ? await mountinfo.text()
        : "20 1 0:30 / / rw - ext4 source rw\n",
    };
  }
  await appendFile(join(dirname(parent), "tree-tools.log"), `${argv.join(" ")}\n`);
  if (measuring) {
    const stats = join(dirname(parent), "tree-stats");
    const result = await runTreeCommand(
      (await Bun.file(stats).exists()) ? ["/bin/cat", stats] : ["/usr/bin/printf", "d 8:1 2 8\n"],
      onLine,
    );
    const failed = await Bun.file(join(dirname(parent), "tree-find-fail")).exists();
    return { ...result, code: failed ? 1 : result.code };
  }
  if (await Bun.file(join(dirname(parent), "tree-rm-fail")).exists()) {
    await runTreeCommand(["/bin/rm", "-f", "--", join(leaf, "first")]);
    return { code: 1, stdout: "" };
  }
  await grantAccess(leaf);
  return await runTreeCommand(["/bin/rm", "-rf", "--", leaf]);
};

async function rootInode(fs: WorkspaceFilesystem, path: string): Promise<bigint> {
  const { parentFd, workspaceFd } = fs.openWorkspace(path);
  try {
    return (await fs.entryStat(workspaceFd)).ino;
  } finally {
    fs.closeFd(parentFd);
    fs.closeFd(workspaceFd);
  }
}

function alterRegularStat(
  fs: WorkspaceFilesystem,
  alter: (info: Awaited<ReturnType<WorkspaceFilesystem["entryStat"]>>) => void,
): void {
  const open = fs.openRegular.bind(fs);
  const stat = fs.entryStat.bind(fs);
  let opened: number | undefined;
  fs.openRegular = (parent, name): number => (opened = open(parent, name));
  fs.entryStat = async (fd): ReturnType<WorkspaceFilesystem["entryStat"]> => {
    const info = await stat(fd);
    if (fd === opened) alter(info);
    return info;
  };
}

function inspectionFault(fs: WorkspaceFilesystem, scenario: string | undefined): void {
  switch (scenario) {
    case "inspection-dir-swap": {
      const open = fs.childDirectory.bind(fs);
      fs.childDirectory = (parent, name): number | undefined =>
        open(parent, name === "target" ? "alternate" : name);
      return;
    }
    case "inspection-file-swap": {
      const open = fs.openRegular.bind(fs);
      fs.openRegular = (parent, name): number =>
        open(parent, name === "target" ? "alternate" : name);
      return;
    }
    case "inspection-file-not-regular":
      alterRegularStat(fs, (info) => {
        info.mode = BigInt(constants.S_IFDIR) | (info.mode & 0o7777n);
      });
      return;
    case "inspection-size-changed":
    case "inspection-size-precheck":
      alterRegularStat(fs, (info) => {
        info.size = scenario === "inspection-size-precheck" ? 5n : 1n;
      });
      return;
    case "inspection-special-mode": {
      // Portable filesystems may clear setuid/setgid on chmod, so inject the stat bits.
      const stat = fs.entryStat.bind(fs);
      fs.entryStat = async (fd): ReturnType<WorkspaceFilesystem["entryStat"]> => {
        const info = await stat(fd);
        info.mode |= 0o7000n;
        return info;
      };
      return;
    }
    case "inspection-setuid": {
      const stat = fs.entryStat.bind(fs);
      fs.entryStat = async (fd): ReturnType<WorkspaceFilesystem["entryStat"]> => {
        const info = await stat(fd);
        if (info.isDirectory()) info.mode |= 0o4000n;
        return info;
      };
      return;
    }
    case undefined:
    default:
      return;
  }
}

// An adoption revalidate launch passes its marker directory, an absolute path, ahead of any scenario.
const inspectScenario = (): string | undefined =>
  Bun.argv[5]?.startsWith("/") === true ? Bun.argv[6] : Bun.argv[5];

const portableInspect: typeof inspectWorkspace = async (fs, path, _budget, write, mode) => {
  const scenario = inspectScenario();
  inspectionFault(fs, scenario);
  if (scenario === "inspection-device" || scenario === "inspection-mount") {
    const root = await rootInode(fs, path);
    const entryStat = fs.entryStat.bind(fs);
    if (scenario === "inspection-device")
      fs.entryStat = async (fd): ReturnType<WorkspaceFilesystem["entryStat"]> => {
        const info = await entryStat(fd);
        if (info.ino !== root) info.dev += 1n;
        return info;
      };
    else
      fs.mountId = async (fd): Promise<string> =>
        (await entryStat(fd)).ino === root ? "root" : "foreign";
  }
  const limits =
    scenario === "inspection-budget" || scenario === "inspection-size-precheck"
      ? { entries: 2, bytes: 4 }
      : undefined;
  await inspectWorkspace(
    fs,
    path,
    limits,
    scenario === "inspection-output-trace"
      ? async (chunk): Promise<void> => {
          await appendFile(
            join(dirname(path), "inspection-writes"),
            `${String(Buffer.byteLength(chunk))}\n`,
          );
          await Bun.write(Bun.stdout, chunk);
        }
      : write,
    mode,
  );
};

function traceDirectories(fs: WorkspaceFilesystem, trace: string, onEntry: () => void): void {
  const open = fs.openSourceDirectory.bind(fs);
  let sequence = 0;
  fs.openSourceDirectory = async (fd): ReturnType<WorkspaceFilesystem["openSourceDirectory"]> => {
    const dir = await open(fd);
    const id = String(++sequence);
    await appendFile(trace, `open ${id}\n`);
    return {
      read: async (): ReturnType<typeof dir.read> => {
        const entry = await dir.read();
        await appendFile(trace, `read ${id}\n`);
        if (entry !== null) onEntry();
        return entry;
      },
      close: async (): Promise<void> => {
        await dir.close();
        await appendFile(trace, `close ${id}\n`);
      },
    };
  };
}

function recordHeaderInput(): { read: () => ReadableStream<Uint8Array>; close: () => void } {
  const path = Bun.argv[3];
  if (path === undefined) throw new Error("missing workspace");
  const sink = join(dirname(path), "helper-stdin");
  return {
    read: (): ReadableStream<Uint8Array> => {
      const upstream = Bun.stdin.stream().getReader();
      return new ReadableStream<Uint8Array>({
        async pull(controller): Promise<void> {
          const item = await upstream.read();
          if (item.done) {
            controller.close();
            return;
          }
          await appendFile(sink, item.value);
          controller.enqueue(item.value);
        },
      });
    },
    close: (): void => undefined,
  };
}

function fixtureInput(): { read: () => ReadableStream<Uint8Array>; close: () => void } {
  let close = (): void => undefined;
  return {
    read: (): ReadableStream<Uint8Array> => {
      const upstream = Bun.stdin.stream().getReader();
      let closed = false;
      return new ReadableStream<Uint8Array>({
        start(controller): void {
          close = (): void => {
            if (closed) return;
            closed = true;
            controller.close();
          };
        },
        async pull(controller): Promise<void> {
          const item = await upstream.read();
          if (closed) return;
          if (item.done) controller.close();
          else controller.enqueue(item.value);
        },
      });
    },
    close: (): void => {
      close();
    },
  };
}

function tracedRemoval(
  fs: WorkspaceFilesystem,
  scenario: string | undefined,
  close: () => void,
): void {
  const path = Bun.argv[3];
  if (path === undefined) throw new Error("missing workspace");
  const remove = fs.removeEntry.bind(fs);
  let removed = false;
  fs.removeEntry = (fd, name, allowNonEmpty): boolean => {
    const result = remove(fd, name, allowNonEmpty);
    if (result) {
      removed = true;
      if (scenario === "removal-cancel-now") close();
    }
    return result;
  };
  traceDirectories(fs, join(dirname(path), "removal-streams"), () => {
    if (removed && scenario === "removal-cancel-dirent") close();
  });
}

// Records how many directories a removal opens in all, and the most it holds open at once.
function countDirectories(fs: WorkspaceFilesystem): void {
  const path = Bun.argv[3];
  if (path === undefined) throw new Error("missing workspace");
  const open = fs.childDirectory.bind(fs);
  const close = fs.closeFd.bind(fs);
  const held = new Set<number>();
  const counts = { opened: 0, peak: 0 };
  fs.childDirectory = (parent, name): number | undefined => {
    const fd = open(parent, name);
    if (fd === undefined) return undefined;
    held.add(fd);
    counts.opened++;
    counts.peak = Math.max(counts.peak, held.size);
    writeFileSync(join(dirname(path), "removal-directories"), JSON.stringify(counts));
    return fd;
  };
  fs.closeFd = (fd): void => {
    held.delete(fd);
    close(fd);
  };
}

// Publication input reaches EOF as soon as a directory takes its final mode, before its fsync.
function cancelAfterMode(fs: WorkspaceFilesystem, close: () => void): void {
  const directoryMode = fs.directoryMode.bind(fs);
  fs.directoryMode = async (fd, mode): Promise<void> => {
    await directoryMode(fd, mode);
    close();
    // One turn of the event loop lets the helper's pending publication read see the EOF.
    await setImmediate();
  };
}

if (import.meta.main) {
  const scenario = Bun.argv[5];
  const input =
    scenario === "record-header"
      ? recordHeaderInput()
      : scenario?.startsWith("removal-cancel-") === true || scenario === "mode-cancel"
        ? fixtureInput()
        : undefined;
  await workspaceHelperMain(
    () => {
      const fs = portableWorkspaceFilesystem();
      if (scenario === "mode-cancel") cancelAfterMode(fs, () => input?.close());
      else if (scenario === "removal-count") countDirectories(fs);
      else if (input !== undefined || scenario === "removal-trace")
        tracedRemoval(fs, scenario, () => input?.close());
      return fs;
    },
    portableTreeCommand,
    portableInspect,
    {
      ...(input === undefined ? {} : { readInput: input.read }),
      ...(scenario === "removal-cap" ? { removalEntryLimit: 2 } : {}),
    },
  );
}
