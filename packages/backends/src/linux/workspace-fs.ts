import { SyncQuota, SyncReject } from "@cell/executor";
import { dlopen, read } from "bun:ffi";
import { constants, fchmod, fchown, fstat, write } from "node:fs";
import { statfs } from "node:fs/promises";
import { constants as os } from "node:os";
import { getuid } from "node:process";
import { promisify } from "node:util";

const linux = process.platform === "linux";
const errnoSymbol = linux ? "__errno_location" : "__error";
// Bun's fs API does not expose dirfd-relative operations. Keep the libc surface in the helper.
const native = dlopen(linux ? "libc.so.6" : "/usr/lib/libSystem.B.dylib", {
  [errnoSymbol]: { args: [], returns: "ptr" },
  openat: { args: ["i32", "buffer", "i32", "u32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
  mkdirat: { args: ["i32", "buffer", "u32"], returns: "i32" },
  unlinkat: { args: ["i32", "buffer", "i32"], returns: "i32" },
  renameat: { args: ["i32", "buffer", "i32", "buffer"], returns: "i32" },
  symlinkat: { args: ["buffer", "i32", "buffer"], returns: "i32" },
  fchownat: { args: ["i32", "buffer", "u32", "u32", "i32"], returns: "i32" },
  utimensat: { args: ["i32", "buffer", "buffer", "i32"], returns: "i32" },
  fchdir: { args: ["i32"], returns: "i32" },
}).symbols;

const atCwd = linux ? -100 : -2;
const atRemoveDir = linux ? 0x200 : 0x80;
const atNoFollow = linux ? 0x100 : 0x20;
const directoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY;
const freshFileFlags =
  constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY;

const stat = promisify(fstat);
const chmod = promisify(fchmod);
const chown = promisify(fchown);
export type Identity = { readonly uid: number; readonly gid: number };

function component(name: string): Buffer {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
    throw new SyncReject();
  return Buffer.from(name + "\0");
}

function errno(): number {
  const ptr = native[errnoSymbol]?.();
  if (ptr === undefined || ptr === null) throw new Error("filesystem error unavailable");
  return read.i32(ptr);
}

function fail(code = errno()): never {
  if (code === os.errno.ENOSPC || code === os.errno.EDQUOT) throw new SyncQuota();
  throw new SyncReject();
}

export function closeFd(fd: number): void {
  native.close(fd);
}

export function childDirectory(fd: number, name: string): number | undefined {
  const child = native.openat(fd, component(name), directoryFlags, 0);
  if (child >= 0) return child;
  const code = errno();
  if (code !== os.errno.ENOENT) fail(code);
  return undefined;
}

function requiredDirectory(fd: number, name: string): number {
  const child = childDirectory(fd, name);
  if (child === undefined) throw new SyncReject();
  return child;
}

export function pathParent(root: number, parts: readonly string[]): number {
  let fd = native.openat(root, Buffer.from(".\0"), directoryFlags, 0);
  if (fd < 0) fail();
  try {
    for (const name of parts) {
      const next = childDirectory(fd, name);
      closeFd(fd);
      if (next === undefined) return -1;
      fd = next;
    }
    return fd;
  } catch (error) {
    closeFd(fd);
    throw error;
  }
}

export function openWorkspace(path: string): { parent: number; workspace: number } {
  if (!path.startsWith("/")) throw new SyncReject();
  const parts = path.slice(1).split("/");
  const leaf = parts.pop();
  if (leaf === undefined) throw new SyncReject();
  const filesystemRoot = native.openat(atCwd, Buffer.from("/\0"), directoryFlags, 0);
  if (filesystemRoot < 0) fail();
  try {
    const parent = pathParent(filesystemRoot, parts);
    if (parent < 0) throw new SyncReject();
    try {
      return { parent, workspace: requiredDirectory(parent, leaf) };
    } catch (error) {
      closeFd(parent);
      throw error;
    }
  } finally {
    closeFd(filesystemRoot);
  }
}

export async function storageIdentity(
  parent: number,
  workspace: number,
  bytes: number,
  entries: number,
): Promise<Identity> {
  const [location, owner] = await Promise.all([stat(parent), stat(workspace)]);
  if (location.dev !== owner.dev || native.fchdir(parent) !== 0) throw new SyncReject();
  const free = await statfs(".", { bigint: true });
  // Reserve the batch and the stage directory as well as the incoming entries.
  if (BigInt(bytes) > free.bavail * free.bsize || BigInt(entries + 2) > free.ffree)
    throw new SyncQuota();
  return { uid: owner.uid, gid: owner.gid };
}

export function mkdirIn(fd: number, name: string, shared = false): void {
  if (native.mkdirat(fd, component(name), 0o700) === 0) return;
  const code = errno();
  if (!shared || code !== os.errno.EEXIST) fail(code);
}

export async function openStage(parent: number): Promise<number> {
  mkdirIn(parent, ".stage", true);
  const stage = requiredDirectory(parent, ".stage");
  try {
    const info = await stat(stage);
    if (info.uid !== getuid?.() || (info.mode & 0o777) !== 0o700) throw new SyncReject();
    return stage;
  } catch (error) {
    closeFd(stage);
    throw error;
  }
}

export function moveEntry(from: number, key: string, to: number, name: string): void {
  if (native.renameat(from, component(key), to, component(name)) !== 0) fail();
}

export function removeEntry(fd: number, name: string): void {
  const path = component(name);
  if (native.unlinkat(fd, path, 0) === 0 || errno() === os.errno.ENOENT) return;
  if (native.unlinkat(fd, path, atRemoveDir) !== 0) fail();
}

export function setTimestamp(fd: number, name: string, ms: number): void {
  const sec = BigInt(Math.floor(ms / 1000));
  const ns = BigInt(ms % 1000) * 1_000_000n;
  if (
    native.utimensat(fd, component(name), new BigInt64Array([sec, ns, sec, ns]), atNoFollow) !== 0
  )
    fail();
}

export async function directoryMode(fd: number, mode: number): Promise<void> {
  await chmod(fd, mode);
}

export async function stageDirectory(fd: number, name: string, owner: Identity): Promise<void> {
  mkdirIn(fd, name);
  const directory = requiredDirectory(fd, name);
  try {
    await chown(directory, owner.uid, owner.gid);
  } finally {
    closeFd(directory);
  }
}

export function stageLink(fd: number, name: string, link: string, owner: Identity): void {
  const path = component(name);
  if (link.includes("\0") || native.symlinkat(Buffer.from(link + "\0"), fd, path) !== 0) fail();
  if (native.fchownat(fd, path, owner.uid, owner.gid, atNoFollow) !== 0) fail();
}

function writeChunk(fd: number, value: Uint8Array): Promise<number> {
  return new Promise((resolve, reject) => {
    write(fd, value, 0, value.byteLength, null, (error, count) => {
      if (error === null) resolve(count);
      else reject(error);
    });
  });
}

export async function stageFile(
  fd: number,
  name: string,
  mode: number,
  owner: Identity,
  chunks: AsyncIterable<Uint8Array>,
): Promise<void> {
  const file = native.openat(fd, component(name), freshFileFlags, 0o600);
  if (file < 0) fail();
  try {
    for await (const chunk of chunks) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        offset += await writeChunk(file, chunk.subarray(offset));
      }
    }
    await chown(file, owner.uid, owner.gid);
    await chmod(file, mode);
  } finally {
    closeFd(file);
  }
}
