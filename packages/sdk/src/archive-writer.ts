import { MAX_TRANSFER_BYTES } from "@cell/contract";

export type ArchiveInput =
  | { path: string; type: "file"; mode: number; mtime: number; data: Uint8Array }
  | { path: string; type: "directory"; mode: number; mtime: number }
  | { path: string; type: "symlink"; mode: number; mtime: number; link: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const blockSize = 512;
export type ArchiveWriterOptions = {
  /** Maximum number of entries accepted by this writer. Defaults to 100,000. */
  maxEntries?: number;
  /** Maximum PAX metadata bytes per entry. Defaults to 1 MiB. */
  maxPaxBytes?: number;
};

function encoded(value: string): Uint8Array {
  const bytes = encoder.encode(value);
  if (value.includes("\0") || decoder.decode(bytes) !== value)
    throw new Error("Invalid archive text");
  return bytes;
}

function compare(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function names(path: string): [string, string] | undefined {
  if (encoded(path).length <= 100) return [path, ""];
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (encoded(prefix).length <= 155 && encoded(name).length <= 100) return [name, prefix];
  }
  return undefined;
}

function record(key: string, value: string): Uint8Array {
  const body = `${key}=${value}\n`;
  const size = encoded(body).length;
  let length = size + 2;
  while (length !== size + String(length).length + 1) length = size + String(length).length + 1;
  return encoded(`${String(length)} ${body}`);
}

function header(
  name: string,
  prefix: string,
  type: string,
  mode: number,
  size: number,
  seconds: number,
  link: string,
): Uint8Array {
  const result = new Uint8Array(blockSize);
  const put = (offset: number, value: string): void => {
    result.set(encoder.encode(value), offset);
  };
  const number = (offset: number, length: number, value: number): void => {
    put(offset, `${value.toString(8).padStart(length - 1, "0")}\0`);
  };
  put(0, name);
  number(100, 8, mode);
  number(108, 8, 0);
  number(116, 8, 0);
  number(124, 12, size);
  number(136, 12, seconds);
  result.fill(32, 148, 156);
  put(156, type);
  put(157, link);
  put(257, "ustar\0");
  put(263, "00");
  put(345, prefix);
  number(
    148,
    8,
    result.reduce((sum, byte) => sum + byte, 0),
  );
  return result;
}

function padded(size: number): number {
  return Math.ceil(size / blockSize) * blockSize;
}

type Prepared = {
  entry: ArchiveInput;
  name: string;
  prefix: string;
  link: string;
  pax: Uint8Array[];
  size: number;
  seconds: number;
};

function prepare(
  entries: readonly ArchiveInput[],
  options: ArchiveWriterOptions,
): { items: Prepared[]; bytes: number } {
  const maxEntries = options.maxEntries ?? 100_000;
  const maxPax = options.maxPaxBytes ?? 1024 * 1024;
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 0 ||
    !Number.isSafeInteger(maxPax) ||
    maxPax < 0
  )
    throw new Error("Invalid archive writer policy");
  if (entries.length > maxEntries) throw new Error("Archive entry limit exceeded");
  let previous: Uint8Array = new Uint8Array();
  let wire = 1024;
  let payload = 0;
  const items = entries.map((input) => {
    const entry = { ...input };
    const path = encoded(entry.path);
    if (
      entry.path.includes("\\") ||
      entry.path.split("/").some((part) => !part || part === "." || part === "..") ||
      compare(previous, path) >= 0
    )
      throw new Error("Invalid archive path or order");
    previous = path;
    if (
      !Number.isSafeInteger(entry.mode) ||
      entry.mode < 0 ||
      entry.mode > 0o777 ||
      !Number.isSafeInteger(entry.mtime) ||
      entry.mtime < 0
    )
      throw new Error("Invalid archive metadata");
    const size = entry.type === "file" ? entry.data.length : 0;
    const link = entry.type === "symlink" ? entry.link : "";
    const linkBytes = encoded(link);
    const parts = names(entry.path);
    const seconds = Math.floor(entry.mtime / 1000);
    const pax: Uint8Array[] = [];
    if (parts === undefined) pax.push(record("path", entry.path));
    if (linkBytes.length > 100) pax.push(record("linkpath", link));
    if (entry.mtime % 1000 !== 0 || seconds > 0o77777777777)
      pax.push(
        record("mtime", `${String(seconds)}.${String(entry.mtime % 1000).padStart(3, "0")}`),
      );
    const paxSize = pax.reduce((sum, item) => sum + item.length, 0);
    if (paxSize > maxPax) throw new Error("Archive metadata limit exceeded");
    payload += size;
    wire += blockSize + padded(size) + (paxSize > 0 ? blockSize + padded(paxSize) : 0);
    if (payload > MAX_TRANSFER_BYTES || wire > MAX_TRANSFER_BYTES)
      throw new Error("Archive size limit exceeded");
    return {
      entry,
      name: parts?.[0] ?? "PaxEntry",
      prefix: parts?.[1] ?? "",
      link: linkBytes.length > 100 ? "" : link,
      pax,
      size,
      seconds: seconds > 0o77777777777 ? 0 : seconds,
    };
  });
  return { items, bytes: wire };
}

function* paxChunks(pax: Uint8Array[]): Generator<Uint8Array> {
  const size = pax.reduce((sum, bytes) => sum + bytes.length, 0);
  if (size === 0) return;
  yield header("PaxHeader", "", "x", 0, size, 0, "");
  yield* pax;
  if (padded(size) !== size) yield new Uint8Array(padded(size) - size);
}

function* chunks(entries: readonly Prepared[]): Generator<Uint8Array> {
  for (const item of entries) {
    yield* paxChunks(item.pax);
    const type = item.entry.type === "file" ? "0" : item.entry.type === "directory" ? "5" : "2";
    yield header(item.name, item.prefix, type, item.entry.mode, item.size, item.seconds, item.link);
    if (item.entry.type === "file" && item.size > 0) yield item.entry.data;
    if (padded(item.size) !== item.size) yield new Uint8Array(padded(item.size) - item.size);
  }
  yield new Uint8Array(1024);
}

/**
 * Validates the archive and computes its exact wire size before streaming.
 * Input buffers must not be mutated from preparation until all stream iteration finishes.
 */
export function prepareArchive(
  entries: readonly ArchiveInput[],
  options: ArchiveWriterOptions = {},
): {
  bytes: number;
  stream(): AsyncGenerator<Uint8Array>;
} {
  const prepared = prepare(entries, options);
  return {
    bytes: prepared.bytes,
    async *stream(): AsyncGenerator<Uint8Array> {
      for (const chunk of chunks(prepared.items)) yield await Promise.resolve(chunk);
    },
  };
}

export async function* writeArchive(
  entries: readonly ArchiveInput[],
  options: ArchiveWriterOptions = {},
): AsyncGenerator<Uint8Array> {
  yield* prepareArchive(entries, options).stream();
}
