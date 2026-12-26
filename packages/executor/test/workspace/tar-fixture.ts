import { SyncQuota, SyncReject, type TarArchiveReader } from "@cell/executor";

export const blockBytes = 512;
export const MIB = 1024 * 1024;

const encoder = new TextEncoder();

export function join(...parts: readonly Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

/** A ustar header with a valid checksum. */
export function header(name: string, type = "0", size = 0): Uint8Array {
  const block = new Uint8Array(blockBytes);
  const put = (offset: number, value: string): void => {
    block.set(encoder.encode(value), offset);
  };
  put(0, name);
  put(100, "0000644\0");
  put(124, size.toString(8).padStart(11, "0") + "\0");
  put(136, "00000000000\0");
  put(148, " ".repeat(8));
  put(156, type);
  put(257, "ustar\0");
  put(263, "00");
  const sum = block.reduce((total, byte) => total + byte, 0);
  put(148, sum.toString(8).padStart(7, "0") + "\0");
  return block;
}

export function paxRecord(key: string, value: string): Uint8Array {
  const body = encoder.encode(` ${key}=${value}\n`);
  let length = body.length + 1;
  while (String(length).length + body.length !== length) length += 1;
  return join(encoder.encode(String(length)), body);
}

/** An extended header, `x` for the next entry or `g` for every later one, and its records. */
export function extended(type: "x" | "g", ...records: readonly Uint8Array[]): Uint8Array {
  const payload = join(...records);
  const padding = (blockBytes - (payload.length % blockBytes)) % blockBytes;
  return join(header("pax", type, payload.length), payload, new Uint8Array(padding));
}

/** The members followed by the two zero blocks that end an archive. */
export function archive(...members: readonly Uint8Array[]): Uint8Array {
  return join(...members, new Uint8Array(2 * blockBytes));
}

export async function outcomeOf(reader: TarArchiveReader): Promise<string> {
  try {
    await reader.read();
    return "accepted";
  } catch (error) {
    if (error instanceof SyncQuota) return "quota";
    if (error instanceof SyncReject) return "reject";
    throw error;
  }
}
