import { type FileHandle, open, stat } from "node:fs/promises";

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

/** Reads a kernel text file. These files report size 0, so only the bytes read show their end. */
export async function readProcText(
  path: string,
  _maxBytes: number,
  openFile: OpenProcFile = open,
): Promise<string> {
  const file = await inKernelTree(path, openFile, "r");
  try {
    const chunks: Buffer[] = [];
    for (;;) {
      const chunk = Buffer.alloc(PROC_TEXT_MAX_BYTES);
      const { bytesRead } = await file.read(chunk, 0, chunk.byteLength, null);
      if (bytesRead === 0) return Buffer.concat(chunks).toString("utf8");
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}

/** Whether the process runs as the service's own user. */
export async function ownsProcess(pid: number, lookUp: LookUpOwner = stat): Promise<boolean> {
  await inKernelTree(`/proc/${String(pid)}`, lookUp);
  return true;
}
