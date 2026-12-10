import type { FileHandle } from "node:fs/promises";

import { constants } from "node:fs";
import { getuid } from "node:process";

async function openFile(open: (flags: number) => Promise<FileHandle>): Promise<FileHandle> {
  try {
    return await open(constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error("Could not open private file");
  }
}

/** Read at most maxBytes from a trusted configured path, without following its final symlink. */
export async function readPrivateFile(
  open: (flags: number) => Promise<FileHandle>,
  maxBytes: number,
): Promise<Uint8Array> {
  await using file = await openFile(open);
  const details = await file.stat();
  if (!details.isFile() || (details.mode & 0o077) !== 0 || details.uid !== getuid?.()) {
    throw new Error("Expected a private regular file owned by the node user");
  }
  // Bound the read even if the file grows after the descriptor was checked.
  const buffer = new Uint8Array(maxBytes);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}
