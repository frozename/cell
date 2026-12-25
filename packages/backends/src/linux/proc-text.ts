import { type FileHandle, open, stat } from "node:fs/promises";
import { getuid } from "node:process";

/** The most any read of a kernel text file takes. */
export const PROC_TEXT_MAX_BYTES = 16_384;

/** Opens a file of the kernel's process or cgroup tree. */
export type OpenProcFile = (
  path: string,
  flags: "r",
) => Promise<Pick<FileHandle, "close" | "read">>;

/** Looks up the owner of a process directory, which is the user the process runs as. */
export type LookUpOwner = (path: string) => Promise<{ readonly uid: number }>;

/** Runs a file operation only on a path that stays below the process or the cgroup tree. */
function inKernelTree<T, Args extends unknown[]>(
  path: string,
  operation: (path: string, ...args: Args) => T,
  ...args: Args
): T {
  if (!/^\/(?:proc|sys\/fs\/cgroup)\//.test(path) || path.split("/").includes(".."))
    throw new Error("invalid kernel record path");
  return operation(path, ...args);
}

/**
 * Reads at most the first `maxBytes` bytes of a kernel text file. These files report size 0 and can
 * return a record in pieces, so the limit is on the bytes read and only an empty read is the end.
 */
export async function readProcText(
  path: string,
  maxBytes: number,
  openFile: OpenProcFile = open,
): Promise<string> {
  const text = Buffer.alloc(Math.min(maxBytes, PROC_TEXT_MAX_BYTES));
  const file = await inKernelTree(path, openFile, "r");
  try {
    let length = 0;
    while (length < text.byteLength) {
      const { bytesRead } = await file.read(text, length, text.byteLength - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return text.toString("utf8", 0, length);
  } finally {
    await file.close();
  }
}

/**
 * Whether the process runs as the service's own user. The kernel gives the process directory the
 * effective user of the process, whatever the process does to its other records.
 */
export async function ownsProcess(pid: number, lookUp: LookUpOwner = stat): Promise<boolean> {
  const { uid } = await inKernelTree(`/proc/${String(pid)}`, lookUp);
  return uid === getuid?.();
}
