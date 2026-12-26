import type { BigIntStats, Dirent } from "node:fs";

import {
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  type WorkspaceStorageBudget,
} from "@cell/executor";
import { dlopen, read } from "bun:ffi";
import { constants, fchmod, fchown, fstat, fsync, read as readFileBytes, write } from "node:fs";
import { copyFile, lstat, opendir, statfs } from "node:fs/promises";
import { constants as os, release } from "node:os";
import { getuid } from "node:process";
import { getSystemErrorName, promisify } from "node:util";

import { barrierForKernel, FilesystemSyncError } from "./workspace-barrier.js";
import { maxBatchEntries } from "./workspace-protocol.js";

const directoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY;
const regularFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const freshFileFlags =
  constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY;

// A forced clone shares extents or fails: it never falls back to copying, and never links.
const cloneFlags = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE;

/**
 * The two calls that take a content store file by path. The path comes from the node in the batch
 * header, which the helper has checked to be absolute and normalized; the file is only ever read,
 * and what a clone of it staged is verified through a descriptor before it is used. These are the
 * only paths outside the workspace the helper reads; docs/adr/0011 records why, and that no other
 * computed path may go through this table.
 */
const storeFiles = { copyFile, lstat };

const stat = promisify(fstat);
const chmod = promisify(fchmod);
const chown = promisify(fchown);
const sync = promisify(fsync);
const readChunk = promisify(readFileBytes);

export type Identity = { readonly uid: number; readonly gid: number };

interface SourceDirectory {
  read(): Promise<Dirent | Buffer | null>;
  close(): Promise<void>;
}

interface WorkspaceAbi {
  readonly library: string;
  readonly errnoSymbol: string;
  readonly atCwd: number;
  readonly atRemoveDir: number;
  readonly atNoFollow: number;
  readonly linkHandle: number;
  readonly readLinkAtHandle?: boolean;
  /**
   * A rename that fails with EEXIST instead of replacing an existing target:
   * Linux renameat2 RENAME_NOREPLACE, Darwin renameatx_np RENAME_EXCL. Without
   * it, exclusive moves fail closed.
   */
  readonly exclusiveRename?: { readonly symbol: string; readonly flag: number };
  readonly mountId?: (libc: WorkspaceLibc, fd: number) => Promise<string>;
  /**
   * Flushes the whole filesystem holding `fd`. Absent where the host has no such call or
   * its syncfs does not report writeback errors; staged files are then fsynced one by one.
   */
  readonly syncFilesystem?: (fd: number) => void;
  readonly freeSpace: (
    parentFd: number,
    parentPath: string,
  ) => Promise<{
    readonly bavail: bigint;
    readonly bsize: bigint;
    readonly ffree: bigint;
  }>;
}

// Bun's fs API does not expose dirfd-relative operations.
const calls = {
  openat: { args: ["i32", "buffer", "i32", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
  mkdirat: { args: ["i32", "buffer", "u32"], returns: "i32" },
  unlinkat: { args: ["i32", "buffer", "i32"], returns: "i32" },
  renameat: { args: ["i32", "buffer", "i32", "buffer"], returns: "i32" },
  symlinkat: { args: ["buffer", "i32", "buffer"], returns: "i32" },
  readlinkat: { args: ["i32", "buffer", "buffer", "u64"], returns: "i64" },
  fchownat: { args: ["i32", "buffer", "u32", "u32", "i32"], returns: "i32" },
  utimensat: { args: ["i32", "buffer", "buffer", "i32"], returns: "i32" },
  futimens: { args: ["i32", "buffer"], returns: "i32" },
  fchdir: { args: ["i32"], returns: "i32" },
} as const;

type WorkspaceLibc = ReturnType<typeof dlopen<typeof calls>>["symbols"] & { errno(): number };

function openLibc(abi: WorkspaceAbi): WorkspaceLibc {
  const { symbols } = dlopen(abi.library, calls);
  const addresses = dlopen(abi.library, {
    [abi.errnoSymbol]: { args: [], returns: "ptr" },
  }).symbols;
  const location = addresses[abi.errnoSymbol];
  if (location === undefined) throw new SyncUnavailable("filesystem errno symbol unavailable");
  return {
    ...symbols,
    errno: (): number => {
      const ptr = location();
      if (ptr === null) throw new SyncUnavailable("filesystem errno unavailable");
      return read.i32(ptr);
    },
  };
}

/**
 * The kernel release is read once, here, at helper start. `kernelRelease` is a seam for
 * tests; production reads the running kernel.
 */
export function linuxWorkspaceFilesystem(kernelRelease: string = release()): WorkspaceFilesystem {
  const syncFilesystem = barrierForKernel(kernelRelease);
  return new WorkspaceFilesystem({
    library: "libc.so.6",
    errnoSymbol: "__errno_location",
    atCwd: -100,
    atRemoveDir: 0x200,
    atNoFollow: 0x100,
    linkHandle: 0x200000 | constants.O_NOFOLLOW, // O_PATH
    readLinkAtHandle: true,
    exclusiveRename: { symbol: "renameat2", flag: 1 }, // RENAME_NOREPLACE
    mountId: linuxMountId,
    ...(syncFilesystem === undefined ? {} : { syncFilesystem }),
    // The procfd refers to the already-open, no-follow staging parent.
    freeSpace: async (parentFd) =>
      await statfs(`/proc/self/fd/${String(parentFd)}`, { bigint: true }),
  });
}

async function linuxMountId(libc: WorkspaceLibc, fd: number): Promise<string> {
  // Device numbers cannot distinguish same-device bind mounts. Only a live
  // descriptor number enters this kernel-owned path, never a workspace name.
  const path = Buffer.from(`/proc/self/fdinfo/${String(fd)}\0`);
  const info = libc.openat(-100, path, regularFlags, 0);
  if (info < 0) filesystemFailure(libc.errno());
  try {
    const header = Buffer.alloc(256);
    const { bytesRead } = await readChunk(info, header, 0, header.length, null);
    const id = /^mnt_id:[ \t]*(\d+)\n/m.exec(header.toString("utf8", 0, bytesRead))?.[1];
    if (id === undefined) throw new SyncUnavailable("workspace mount ID unavailable");
    return id;
  } finally {
    libc.close(info);
  }
}

function component(name: string | Buffer): Buffer {
  const text = typeof name === "string" ? name : name.toString("latin1");
  if (text === "" || text === "." || text === ".." || text.includes("/") || text.includes("\0"))
    throw new SyncReject();
  return typeof name === "string" ? Buffer.from(name + "\0") : Buffer.concat([name, Buffer.of(0)]);
}

/** The access and modification timespecs utimensat and futimens take, both set to `ms`. */
function timespecs(ms: number): BigInt64Array {
  const sec = BigInt(Math.floor(ms / 1000));
  const ns = BigInt(ms % 1000) * 1_000_000n;
  return new BigInt64Array([sec, ns, sec, ns]);
}

export function filesystemFailure(code: number): never {
  if (code === os.errno.ENOTDIR || code === os.errno.ELOOP || code === os.errno.ENOTEMPTY)
    throw new SyncReject();
  throw new SyncUnavailable(`workspace filesystem: ${getSystemErrorName(-code)}`);
}

interface OpenWorkspace {
  readonly parentFd: number;
  readonly workspaceFd: number;
  readonly parentPath: string;
}

type ExclusiveRename = (
  fromFd: number,
  from: Buffer,
  toFd: number,
  to: Buffer,
  flags: number,
) => number;

function openExclusiveRename(abi: WorkspaceAbi): ExclusiveRename {
  const exclusive = abi.exclusiveRename;
  if (exclusive === undefined) throw new SyncUnavailable("exclusive rename unavailable");
  const { symbols } = dlopen(abi.library, {
    [exclusive.symbol]: { args: ["i32", "buffer", "i32", "buffer", "u32"], returns: "i32" },
  });
  const rename = symbols[exclusive.symbol];
  if (rename === undefined) throw new SyncUnavailable("exclusive rename unavailable");
  return (fromFd, from, toFd, to, flags): number => rename(fromFd, from, toFd, to, flags);
}

export class WorkspaceFilesystem {
  private readonly native: ReturnType<typeof openLibc>;
  private readonly abi: WorkspaceAbi;
  private exclusive: ExclusiveRename | undefined;

  constructor(abi: WorkspaceAbi) {
    this.abi = abi;
    this.native = openLibc(abi);
  }

  closeFd(fd: number): void {
    this.native.close(fd);
  }

  childDirectory(parentFd: number, name: string | Buffer): number | undefined {
    const childFd = this.native.openat(parentFd, component(name), directoryFlags, 0);
    if (childFd >= 0) return childFd;
    const code = this.native.errno();
    if (code !== os.errno.ENOENT) filesystemFailure(code);
    return undefined;
  }

  private openLeaf(parentFd: number, name: string, flags: number): number {
    const fd = this.native.openat(parentFd, component(name), flags, 0);
    if (fd < 0) filesystemFailure(this.native.errno());
    return fd;
  }

  /** Open any leaf type without following links; undefined only when absent. */
  probeEntry(parentFd: number, name: string): number | undefined {
    const fd = this.native.openat(
      parentFd,
      component(name),
      constants.O_NONBLOCK | this.abi.linkHandle,
      0,
    );
    if (fd >= 0) return fd;
    const code = this.native.errno();
    if (code !== os.errno.ENOENT) filesystemFailure(code);
    return undefined;
  }

  openEntry(parentFd: number, name: string): number {
    // O_NONBLOCK also keeps the portable Darwin test ABI from blocking on FIFOs.
    return this.openLeaf(parentFd, name, constants.O_NONBLOCK | this.abi.linkHandle);
  }

  openRegular(parentFd: number, name: string): number {
    return this.openLeaf(parentFd, name, regularFlags);
  }

  async entryStat(fd: number): Promise<BigIntStats> {
    return await stat(fd, { bigint: true });
  }

  async mountId(fd: number): Promise<string | undefined> {
    return await this.abi.mountId?.(this.native, fd);
  }

  /**
   * Refuses when the descriptors are on different mounts. Device numbers cannot tell
   * same-device bind mounts apart, and the first cross-mount rename would fail with EXDEV
   * after the marker and removals may already be durable. A host without mount IDs keeps
   * the device check made in `preflight`.
   */
  async assertSameMount(workspaceFd: number, ...stagedFds: readonly number[]): Promise<void> {
    const root = await this.mountId(workspaceFd);
    for (const fd of stagedFds) {
      if ((await this.mountId(fd)) !== root) filesystemFailure(os.errno.EXDEV);
    }
  }

  readLink(fd: number, parentFd: number, name: string): Buffer | undefined {
    const atHandle = this.abi.readLinkAtHandle === true;
    const buffer = Buffer.alloc(4096);
    const count = Number(
      this.native.readlinkat(
        atHandle ? fd : parentFd,
        atHandle ? Buffer.from("\0") : component(name),
        buffer,
        BigInt(buffer.length),
      ),
    );
    if (count < 0) filesystemFailure(this.native.errno());
    return count === buffer.length ? undefined : buffer.subarray(0, count);
  }

  private requiredDirectory(parentFd: number, name: string): number {
    const childFd = this.childDirectory(parentFd, name);
    if (childFd === undefined) throw new SyncReject();
    return childFd;
  }

  pathParent(rootFd: number, parts: readonly string[]): number {
    let parentFd = this.native.openat(rootFd, Buffer.from(".\0"), directoryFlags, 0);
    if (parentFd < 0) filesystemFailure(this.native.errno());
    try {
      for (const name of parts) {
        const nextFd = this.childDirectory(parentFd, name);
        this.closeFd(parentFd);
        if (nextFd === undefined) return -1;
        parentFd = nextFd;
      }
      return parentFd;
    } catch (error) {
      this.closeFd(parentFd);
      throw error;
    }
  }

  openParent(path: string): number {
    if (!path.startsWith("/")) throw new SyncReject();
    const rootFd = this.native.openat(this.abi.atCwd, Buffer.from("/\0"), directoryFlags, 0);
    if (rootFd < 0) filesystemFailure(this.native.errno());
    try {
      const parentFd = this.pathParent(rootFd, path.slice(1).split("/"));
      if (parentFd < 0) throw new SyncReject();
      return parentFd;
    } finally {
      this.closeFd(rootFd);
    }
  }

  openWorkspace(path: string): OpenWorkspace {
    const separator = path.lastIndexOf("/");
    const parentPath = path.slice(0, separator);
    const parentFd = this.openParent(parentPath);
    try {
      const workspaceFd = this.requiredDirectory(parentFd, path.slice(separator + 1));
      return { parentFd, workspaceFd, parentPath };
    } catch (error) {
      this.closeFd(parentFd);
      throw error;
    }
  }

  async preflight(
    { parentFd, workspaceFd, parentPath }: OpenWorkspace,
    budget: WorkspaceStorageBudget,
  ): Promise<void> {
    const [parent, workspace, free] = await Promise.all([
      stat(parentFd),
      stat(workspaceFd),
      this.abi.freeSpace(parentFd, parentPath),
    ]);
    if (parent.dev !== workspace.dev) filesystemFailure(os.errno.EXDEV);
    // Reserve the batch and the stage directory as well as the incoming entries.
    if (BigInt(budget.bytes) > free.bavail * free.bsize || BigInt(budget.entries + 2) > free.ffree)
      throw new SyncQuota();
  }

  async workspaceOwner(workspaceFd: number): Promise<Identity> {
    const { uid, gid } = await stat(workspaceFd);
    return { uid, gid };
  }

  async assertSameDevice(parentFd: number, childFd: number): Promise<void> {
    const [parent, child] = await Promise.all([stat(parentFd), stat(childFd)]);
    if (parent.dev !== child.dev) throw new SyncReject();
  }

  mkdirIn(parentFd: number, name: string, allowExisting = false): void {
    if (this.native.mkdirat(parentFd, component(name), 0o700) === 0) return;
    const code = this.native.errno();
    if (!allowExisting || code !== os.errno.EEXIST) filesystemFailure(code);
  }

  private async checkedStage(parentFd: number): Promise<number | undefined> {
    const stageFd = this.childDirectory(parentFd, ".stage");
    if (stageFd === undefined) return undefined;
    try {
      const [info, parent] = await Promise.all([stat(stageFd), stat(parentFd)]);
      if (info.uid !== getuid?.() || (info.mode & 0o777) !== 0o700) throw new SyncReject();
      if (info.dev !== parent.dev) filesystemFailure(os.errno.EXDEV);
      return stageFd;
    } catch (error) {
      this.closeFd(stageFd);
      throw error;
    }
  }

  async markerStage(parentFd: number): Promise<number> {
    this.mkdirIn(parentFd, ".stage", true);
    const stageFd = await this.checkedStage(parentFd);
    if (stageFd === undefined) throw new SyncUnavailable("workspace stage disappeared");
    return stageFd;
  }

  /**
   * The reserved `.quarantine` sibling holds renamed trees awaiting GC purge.
   * Like `.stage`, it must be a node-owned 0700 directory on the same device.
   */
  async quarantineDirectory(parentFd: number): Promise<number> {
    this.mkdirIn(parentFd, ".quarantine", true);
    const dirFd = this.childDirectory(parentFd, ".quarantine");
    if (dirFd === undefined) throw new SyncUnavailable("workspace quarantine disappeared");
    try {
      const [info, parent] = await Promise.all([stat(dirFd), stat(parentFd)]);
      if (info.uid !== getuid?.() || (info.mode & 0o777) !== 0o700) throw new SyncReject();
      if (info.dev !== parent.dev) filesystemFailure(os.errno.EXDEV);
      return dirFd;
    } catch (error) {
      this.closeFd(dirFd);
      throw error;
    }
  }

  async openStage(parentFd: number, key: string): Promise<number> {
    this.mkdirIn(parentFd, ".stage", true);
    const stageFd = await this.checkedStage(parentFd);
    if (stageFd === undefined) throw new SyncUnavailable("workspace stage disappeared");
    try {
      await this.sweepBatch(stageFd, key);
      this.mkdirIn(stageFd, key);
      return stageFd;
    } catch (error) {
      this.closeFd(stageFd);
      throw error;
    }
  }

  private openPublishMarker(stageFd: number, key: string): number | undefined {
    const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY;
    const fd = this.native.openat(stageFd, component(`${key}.publish`), flags, 0);
    if (fd >= 0) return fd;
    const code = this.native.errno();
    if (code !== os.errno.ENOENT) filesystemFailure(code);
    return undefined;
  }

  private async checkPublishMarker(fd: number): Promise<void> {
    const entry = await stat(fd);
    if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== getuid?.()) throw new SyncReject();
  }

  async markPublish(stageFd: number, parentFd: number, key: string): Promise<void> {
    const created = this.native.openat(stageFd, component(`${key}.publish`), freshFileFlags, 0o600);
    if (created < 0 && this.native.errno() !== os.errno.EEXIST)
      filesystemFailure(this.native.errno());
    const fd = created >= 0 ? created : this.openPublishMarker(stageFd, key);
    if (fd === undefined) throw new SyncUnavailable("workspace publish marker disappeared");
    try {
      if (created >= 0) await chmod(fd, 0o600);
      await this.checkPublishMarker(fd);
      await sync(fd);
      await sync(stageFd);
      // A newly created .stage must survive a crash too.
      await sync(parentFd);
    } finally {
      this.closeFd(fd);
    }
  }

  async clearPublishMarker(stageFd: number, key: string): Promise<void> {
    const fd = this.openPublishMarker(stageFd, key);
    if (fd === undefined) return;
    try {
      await this.checkPublishMarker(fd);
      this.removeEntry(stageFd, `${key}.publish`);
      await sync(stageFd);
    } finally {
      this.closeFd(fd);
    }
  }

  async publishMarker(parentFd: number, key: string, clear: boolean): Promise<boolean> {
    const stageFd = await this.checkedStage(parentFd);
    if (stageFd === undefined) return false;
    try {
      if (clear) {
        await this.clearPublishMarker(stageFd, key);
        return false;
      }
      const fd = this.openPublishMarker(stageFd, key);
      if (fd === undefined) return false;
      try {
        await this.checkPublishMarker(fd);
        return true;
      } finally {
        this.closeFd(fd);
      }
    } finally {
      this.closeFd(stageFd);
    }
  }

  openBatch(stageFd: number, key: string): number {
    return this.requiredDirectory(stageFd, key);
  }

  async sweepStage(parentFd: number, key: string): Promise<void> {
    const stageFd = await this.checkedStage(parentFd);
    if (stageFd === undefined) return;
    try {
      await this.sweepBatch(stageFd, key);
      await this.syncDirectory(stageFd);
    } finally {
      this.closeFd(stageFd);
    }
  }

  enterDirectory(dirFd: number): void {
    if (this.native.fchdir(dirFd) !== 0) filesystemFailure(this.native.errno());
  }

  async openSourceDirectory(dirFd: number): Promise<SourceDirectory> {
    this.enterDirectory(dirFd);
    return await opendir(".", { encoding: "buffer" as BufferEncoding, bufferSize: 1 });
  }

  async sweepBatch(stageFd: number, key: string): Promise<void> {
    const batchFd = this.childDirectory(stageFd, key);
    if (batchFd === undefined) return;
    try {
      this.enterDirectory(batchFd);
      // Only flat helper-owned entries can be removed. Never descend into residue.
      const entries = await opendir(".");
      const names: string[] = [];
      for await (const entry of entries) {
        if (names.length === maxBatchEntries)
          throw new SyncUnavailable("workspace stage exceeds entry cap");
        names.push(entry.name);
      }
      for (const name of names) this.removeEntry(batchFd, name);
    } finally {
      this.closeFd(batchFd);
      this.enterDirectory(stageFd);
    }
    this.removeEntry(stageFd, key);
  }

  async syncFile(fd: number): Promise<void> {
    await sync(fd);
  }

  async syncDirectory(fd: number): Promise<void> {
    await sync(fd);
  }

  /** True when a batch is made durable by one filesystem barrier instead of per-file fsync. */
  usesBarrier(): boolean {
    return this.abi.syncFilesystem !== undefined;
  }

  syncBarrier(fd: number): void {
    const barrier = this.abi.syncFilesystem;
    if (barrier === undefined) throw new FilesystemSyncError(os.errno.ENOSYS);
    barrier(fd);
  }

  /**
   * Makes every staged entry durable with one filesystem barrier. The path was chosen
   * before staging (`usesBarrier`): on the per-file path each file was already fsynced
   * through its own write descriptor, so there is nothing to do here. A barrier failure
   * fails the batch and is never retried through fresh descriptors, which could miss
   * the writeback error the failed call consumed.
   */
  syncStaged(batchFd: number): void {
    if (!this.usesBarrier()) return;
    try {
      this.syncBarrier(batchFd);
    } catch (error) {
      const code = error instanceof FilesystemSyncError ? error.code : os.errno.EIO;
      throw new SyncUnavailable(`workspace filesystem: ${getSystemErrorName(-code)}`);
    }
  }

  moveEntry(fromFd: number, key: string | Buffer, toFd: number, name: string): void {
    if (this.native.renameat(fromFd, component(key), toFd, component(name)) !== 0)
      filesystemFailure(this.native.errno());
  }

  /** Rename that never replaces an existing target, even one created after any probe. */
  moveEntryExclusive(fromFd: number, from: string, toFd: number, to: string): void {
    this.exclusive ??= openExclusiveRename(this.abi);
    const flag = this.abi.exclusiveRename?.flag ?? 0;
    if (this.exclusive(fromFd, component(from), toFd, component(to), flag) === 0) return;
    const code = this.native.errno();
    if (code === os.errno.EEXIST || code === os.errno.ENOTEMPTY) throw new SyncReject();
    filesystemFailure(code);
  }

  removeEntry(parentFd: number, name: string | Buffer, allowNonEmpty = false): boolean {
    const path = component(name);
    if (this.native.unlinkat(parentFd, path, 0) === 0) return true;
    const code = this.native.errno();
    if (code === os.errno.ENOENT) return true;
    if (code !== os.errno.EISDIR && code !== os.errno.EPERM) filesystemFailure(code);
    if (this.native.unlinkat(parentFd, path, this.abi.atRemoveDir) !== 0) {
      const directoryError = this.native.errno();
      if (allowNonEmpty && directoryError === os.errno.ENOTEMPTY) return false;
      filesystemFailure(directoryError === os.errno.ENOTDIR ? code : directoryError);
    }
    return true;
  }

  setTimestamp(parentFd: number, name: string, ms: number): void {
    const times = timespecs(ms);
    if (this.native.utimensat(parentFd, component(name), times, this.abi.atNoFollow) !== 0)
      filesystemFailure(this.native.errno());
  }

  async directoryMode(dirFd: number, mode: number): Promise<void> {
    await chmod(dirFd, mode);
  }

  async stageDirectory(parentFd: number, name: string, owner: Identity): Promise<void> {
    this.mkdirIn(parentFd, name);
    const dirFd = this.requiredDirectory(parentFd, name);
    try {
      await chown(dirFd, owner.uid, owner.gid);
    } finally {
      this.closeFd(dirFd);
    }
  }

  stageLink(parentFd: number, name: string, link: string, owner: Identity): void {
    const path = component(name);
    if (link.includes("\0")) throw new SyncReject();
    if (this.native.symlinkat(Buffer.from(link + "\0"), parentFd, path) !== 0)
      filesystemFailure(this.native.errno());
    if (this.native.fchownat(parentFd, path, owner.uid, owner.gid, this.abi.atNoFollow) !== 0)
      filesystemFailure(this.native.errno());
  }

  async stageFile(
    parentFd: number,
    name: string,
    mode: number,
    owner: Identity,
    chunks: AsyncIterable<Uint8Array>,
    mtime?: number,
  ): Promise<void> {
    const fileFd = this.native.openat(parentFd, component(name), freshFileFlags, 0o600);
    if (fileFd < 0) filesystemFailure(this.native.errno());
    try {
      for await (const chunk of chunks) {
        let offset = 0;
        while (offset < chunk.byteLength) {
          offset += await writeChunk(fileFd, chunk.subarray(offset));
        }
      }
      await this.finishFile(fileFd, mode, owner, mtime);
    } finally {
      this.closeFd(fileFd);
    }
  }

  /**
   * Gives a staged file its owner, mode and mtime and, on the per-file path, makes it durable.
   * A written file and a cloned one both end here, so they are published alike.
   */
  async finishFile(fileFd: number, mode: number, owner: Identity, mtime?: number): Promise<void> {
    await chown(fileFd, owner.uid, owner.gid);
    await chmod(fileFd, mode);
    // After the last write, which would move it again, and before the fsync: nothing
    // later fsyncs this inode, and a parent directory's fsync does not portably flush
    // a child's metadata, so a timestamp set after it could be lost while the new
    // bytes and mode survive.
    if (mtime !== undefined && this.native.futimens(fileFd, timespecs(mtime)) !== 0)
      filesystemFailure(this.native.errno());
    // Per-file path: the descriptor the bytes were written or verified through, after the
    // final metadata and before closing it, so an earlier writeback error is still reported.
    if (!this.usesBarrier()) await this.syncFile(fileFd);
  }

  /** Whether the content store's file is itself a regular file, not anything it links to. */
  async regularSource(source: string): Promise<boolean> {
    return (await storeFiles.lstat(source)).isFile();
  }

  /**
   * Share the store file's extents into a new file `name` under `parentFd`: a reflink, never a
   * hard link and never a copy. Fails when the filesystem cannot, or when the name exists. The
   * runtime's clone takes paths, so the directory is entered and the name is given relative to
   * it: no component of the staging path is resolved again. The clone opens its source by path,
   * so the caller checks it first and verifies what was staged afterwards.
   */
  async cloneFile(source: string, parentFd: number, name: string): Promise<void> {
    // Refuses anything but a single component, which the entered directory then resolves.
    component(name);
    this.enterDirectory(parentFd);
    await storeFiles.copyFile(source, name, cloneFlags);
  }
}

function writeChunk(fileFd: number, value: Uint8Array): Promise<number> {
  return new Promise((resolve, reject) => {
    write(fileFd, value, 0, value.byteLength, null, (error, count) => {
      if (error === null) resolve(count);
      else reject(error);
    });
  });
}
