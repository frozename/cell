import { dlopen, read } from "bun:ffi";
import { constants as os } from "node:os";

/** A filesystem-wide sync that failed; `code` is the positive errno, or ENOSYS when unavailable. */
export class FilesystemSyncError extends Error {
  readonly code: number;

  constructor(code: number) {
    super("Filesystem sync failed");
    this.name = "FilesystemSyncError";
    this.code = code;
  }
}

const symbols = {
  syncfs: { args: ["i32"], returns: "i32" },
  __errno_location: { args: [], returns: "ptr" },
} as const;

/** Flushes every dirty page and metadata block of the filesystem holding `fd`. */
export function syncFilesystem(fd: number): void {
  let libc: ReturnType<typeof dlopen<typeof symbols>>;
  try {
    libc = dlopen("libc.so.6", symbols);
  } catch {
    throw new FilesystemSyncError(os.errno.ENOSYS);
  }
  try {
    if (libc.symbols.syncfs(fd) === 0) return;
    const location = libc.symbols.__errno_location();
    throw new FilesystemSyncError(location === null ? os.errno.EIO : read.i32(location));
  } finally {
    libc.close();
  }
}

/**
 * Only these codes mean "this kernel or filesystem has no syncfs", where nothing was
 * written back and per-file fsync is a sound substitute. Any other failure (EIO, ENOSPC,
 * EBADF) may have consumed a writeback error that a freshly opened descriptor would no
 * longer report, so it must fail the batch instead of retrying.
 */
export function barrierUnsupported(error: unknown): boolean {
  return (
    error instanceof FilesystemSyncError &&
    (error.code === os.errno.ENOSYS || error.code === os.errno.EOPNOTSUPP)
  );
}
