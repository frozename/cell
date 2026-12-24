import { constants } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, rm } from "node:fs/promises";

const fs = { copyFile, mkdir, open, readFile, rename, rm };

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
  read(path: string): Promise<Uint8Array>;
  /** Succeeds when the file is already gone. */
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
    return new Uint8Array(await fs.readFile(path));
  },
  async remove(path): Promise<void> {
    await fs.rm(path, { force: true });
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

// The errors a filesystem without extent sharing reports for a forced clone. Anything else (a
// permission error, an existing target, a full disk) is a real failure and is not retried.
const NO_CLONE = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL", "ENOSYS", "ENOTTY"]);

export function cannotClone(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    NO_CLONE.has(error.code)
  );
}
