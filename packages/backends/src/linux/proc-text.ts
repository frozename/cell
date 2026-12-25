import { type FileHandle, open } from "node:fs/promises";

const CHUNK_BYTES = 16_384;

/** Opens a file of the kernel's process or cgroup tree. */
export type OpenProcFile = (
  path: string,
  flags: "r",
) => Promise<Pick<FileHandle, "close" | "read">>;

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
export async function readProcText(path: string, openFile: OpenProcFile = open): Promise<string> {
  const file = await inKernelTree(path, openFile, "r");
  try {
    const chunks: Buffer[] = [];
    for (;;) {
      const chunk = Buffer.alloc(CHUNK_BYTES);
      const { bytesRead } = await file.read(chunk, 0, chunk.byteLength, null);
      if (bytesRead === 0) return Buffer.concat(chunks).toString("utf8");
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}
