import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, rename, rm, rmdir } from "node:fs/promises";

const fs = { copyFile, lstat, mkdir, open, rename, rm, rmdir };

// A swapped-in symlink fails to open instead of redirecting the read, and a FIFO opens at once
// instead of waiting for a writer; the type check then refuses it before any byte is read.
const READ_ENTRY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function notRegular(): Error {
  return Object.assign(new Error("Not a regular file"), { code: "EFTYPE" });
}

/**
 * The filesystem steps of the content store. Blob paths derive from the embedder-configured store
 * root, a namespace digest and a validated hex digest, never from client input; a materialization
 * target is an absolute path the embedder has already confined. The calls go through this table
 * because every path is computed. Tests replace single steps to stage crashes and races.
 */
export interface ContentFiles {
  /**
   * Create the file exclusively, write every byte and fsync it before resolving. Exclusive
   * creation fails on any existing entry, a dangling symlink included, and never follows one.
   */
  write(path: string, data: Uint8Array): Promise<void>;
  /** Read a regular file. Fails on any other entry and never follows a symlink or blocks on a FIFO. */
  read(path: string): Promise<Uint8Array>;
  /** Whether the entry itself, not anything it links to, is a regular file. */
  regular(path: string): Promise<boolean>;
  /**
   * Succeeds when the file is already gone. Removes an empty directory too, but never descends into
   * one: a directory with entries fails with ENOTEMPTY or EEXIST.
   */
  remove(path: string): Promise<void>;
  /**
   * Share the source's extents (reflink) into a new file. Fails when the filesystem cannot; never
   * links. The target is a fresh name in the store's private directory: a forced clone may follow
   * a symlink at its target, so it is never pointed at a caller's directory.
   */
  clone(source: string, target: string): Promise<void>;
  /** Replace the target's directory entry without following it. */
  rename(source: string, target: string): Promise<void>;
  makeDirectory(path: string): Promise<void>;
  /** Make a directory's new entries durable. */
  syncDirectory(path: string): Promise<void>;
}

export const nodeContentFiles: ContentFiles = {
  async write(path, data): Promise<void> {
    const handle = await fs.open(path, "wx", 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  async read(path): Promise<Uint8Array> {
    const handle = await fs.open(path, READ_ENTRY);
    try {
      if (!(await handle.stat()).isFile()) throw notRegular();
      const data = await handle.readFile();
      // A copy only of bytes in a larger buffer: a whole one is not held twice, even for a moment.
      return new Uint8Array(data.byteLength === data.buffer.byteLength ? data.buffer : data);
    } finally {
      await handle.close();
    }
  },
  async regular(path): Promise<boolean> {
    return (await fs.lstat(path)).isFile();
  },
  async remove(path): Promise<void> {
    try {
      await fs.rm(path, { force: true });
    } catch (error) {
      if (!hasCode(error, DIRECTORY)) throw error;
      await fs.rmdir(path);
    }
  },
  async clone(source, target): Promise<void> {
    await fs.copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
  },
  async rename(source, target): Promise<void> {
    await fs.rename(source, target);
  },
  async makeDirectory(path): Promise<void> {
    await fs.mkdir(path, { recursive: true, mode: 0o700 });
  },
  async syncDirectory(path): Promise<void> {
    const handle = await fs.open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};

function hasCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.has(error.code)
  );
}

const DIRECTORY = new Set(["EISDIR", "ERR_FS_EISDIR"]);
const OCCUPIED = new Set(["ENOTEMPTY", "EEXIST"]);

/** The errors remove reports for a directory that still has entries. */
export function occupiedDirectory(error: unknown): boolean {
  return hasCode(error, OCCUPIED);
}

// The errors a filesystem without extent sharing reports for a forced clone. Anything else (a
// permission error, an existing target, a full disk) is a real failure and is not retried.
const NO_CLONE = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL", "ENOSYS", "ENOTTY"]);

export function cannotClone(error: unknown): boolean {
  return hasCode(error, NO_CLONE);
}

// The errors read reports for an entry that is no longer the regular file placed there: a symlink
// refused by no-follow, a FIFO or directory refused by the type check, a socket that cannot be
// opened, or an entry removed or moved. Anything else (an I/O or permission error) is real.
const SWAPPED = new Set(["ELOOP", "EMLINK", "EFTYPE", "ENOENT", "ENOTDIR", "ENXIO", "EOPNOTSUPP"]);

export function swappedEntry(error: unknown): boolean {
  return hasCode(error, SWAPPED);
}
