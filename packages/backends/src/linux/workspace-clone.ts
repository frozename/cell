import { createHash } from "node:crypto";
import { read } from "node:fs";
import { promisify } from "node:util";

import type { Identity, WorkspaceFilesystem } from "./workspace-fs.js";
import type { EntrySource } from "./workspace-protocol.js";

const readChunk = promisify(read);
const chunkBytes = 1024 * 1024;

// What a filesystem, or a pair of them, that cannot share extents answers a forced clone with. The
// same codes can also belong to one file alone (EINVAL for mismatched no-copy-on-write attributes
// on btrfs), so a refusal ends the attempts only for that store file. Refusals of `refusalLimit`
// different store files say the filesystem cannot clone, and the batch stops trying; a batch
// therefore makes at most that many refused attempts. Any other failure says nothing about the
// next file.
const NO_CLONE = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL", "ENOSYS", "ENOTTY"]);
const refusalLimit = 2;

function cannotClone(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    NO_CLONE.has(error.code)
  );
}

/** The filesystem calls a batch's clones make, so a test can stand in for the clone itself. */
export type CloneFilesystem = Pick<
  WorkspaceFilesystem,
  | "closeFd"
  | "cloneFile"
  | "entryStat"
  | "finishFile"
  | "openRegular"
  | "regularSource"
  | "removeEntry"
>;

interface SourcedFile {
  readonly size: number;
  readonly mode: number;
  readonly mtime: number;
  readonly source: EntrySource;
}

/**
 * Stages the files of one batch that the content store offers its own file for, by sharing that
 * file's extents. A clone is only a saving of disk space and writes: the entry's verified bytes
 * are sent with every batch, so whenever a clone cannot be made, or what it staged cannot be
 * shown to be a regular file of its own with the planned size and digest, the staged file is
 * removed and the caller writes the bytes exactly as it does for an entry without a source. The
 * result in the workspace is therefore the same either way.
 */
export class StoreClones {
  /** How many files of the batch were staged by sharing extents. */
  reflinked = 0;
  // At most `refusalLimit` store paths, so a list, not an engine table.
  private readonly refused: string[] = [];
  private readonly fs: CloneFilesystem;
  private readonly buffer = Buffer.allocUnsafe(chunkBytes);

  constructor(fs: CloneFilesystem) {
    this.fs = fs;
  }

  /**
   * True once the file is staged under `name` with its final owner, mode and mtime. False when
   * nothing is staged there and the caller must write the bytes.
   */
  async stage(batchFd: number, name: string, file: SourcedFile, owner: Identity): Promise<boolean> {
    if (this.refused.length >= refusalLimit || this.refused.includes(file.source.file))
      return false;
    if (!(await this.cloned(batchFd, name, file.source.file))) return false;
    if (!(await this.verified(batchFd, name, file, owner))) {
      this.fs.removeEntry(batchFd, name);
      return false;
    }
    this.reflinked += 1;
    return true;
  }

  // Only a regular file is cloned: a symlink is not followed, and a FIFO, which a clone would
  // block on, is not opened. The check and the clone both take the path, so an entry swapped in
  // between them is not caught here. What the clone staged is verified before it is used, so a
  // swap cannot change what is installed; a FIFO swapped in then holds the helper until its
  // timeout fails the apply.
  private async cloned(batchFd: number, name: string, source: string): Promise<boolean> {
    try {
      if (!(await this.fs.regularSource(source))) return false;
      await this.fs.cloneFile(source, batchFd, name);
      return true;
    } catch (error) {
      if (cannotClone(error)) this.refused.push(source);
      // A clone that failed part-way may have left its target behind.
      this.fs.removeEntry(batchFd, name);
      return false;
    }
  }

  // The staged file is opened without following a link and checked through that one descriptor:
  // a regular file with no other link, the planned size and the planned digest. Its final
  // metadata goes through the same descriptor, so what is published is what was verified. A
  // staged file that cannot be opened, read or finished is no better than one that fails a
  // check: the bytes are in hand, and writing them reports whatever is really wrong.
  private async verified(
    batchFd: number,
    name: string,
    file: SourcedFile,
    owner: Identity,
  ): Promise<boolean> {
    let fd: number;
    try {
      fd = this.fs.openRegular(batchFd, name);
    } catch {
      return false;
    }
    try {
      const info = await this.fs.entryStat(fd);
      if (!info.isFile() || info.nlink !== 1n || info.size !== BigInt(file.size)) return false;
      if ((await this.digest(fd, file.size)) !== file.source.sha256) return false;
      await this.fs.finishFile(fd, file.mode, owner, file.mtime);
      return true;
    } catch {
      return false;
    } finally {
      this.fs.closeFd(fd);
    }
  }

  private async digest(fd: number, size: number): Promise<string | undefined> {
    const hash = createHash("sha256");
    let total = 0;
    for (;;) {
      const { bytesRead } = await readChunk(fd, this.buffer, 0, this.buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > size) return undefined;
      hash.update(this.buffer.subarray(0, bytesRead));
    }
    return total === size ? hash.digest("hex") : undefined;
  }
}
