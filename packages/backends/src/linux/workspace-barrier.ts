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
 * Before Linux 5.8 syncfs() can return success although an inode's writeback failed, so
 * a failed background write could be published. From 5.8 it reports the errors recorded
 * since the descriptor was opened. An unknown or unparsable release is unsupported.
 */
export function kernelReportsSyncfsErrors(release: string): boolean {
  const match = /^(\d+)\.(\d+)(?!\d)/.exec(release);
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 5 || (major === 5 && minor >= 8);
}

/** The barrier for this kernel, or undefined so the caller fsyncs every staged file itself. */
export function barrierForKernel(release: string): ((fd: number) => void) | undefined {
  return kernelReportsSyncfsErrors(release) ? syncFilesystem : undefined;
}
