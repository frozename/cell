import { MAX_TRANSFER_BYTES } from "../transfer.js";

export type ArchiveEntryInput =
  | { path: string; type: "file"; mode: number; mtime: number; data: Uint8Array }
  | { path: string; type: "directory"; mode: number; mtime: number }
  | { path: string; type: "symlink"; mode: number; mtime: number; link: string };

/** A regular file in an `export-read` body: the node fixes every other header field. */
export type ExportArchiveFile = { path: string; data: Uint8Array };

/** A planned export member, enough to size its `export-read` body before reading any bytes. */
export type ExportArchiveMember = { path: string; size: number };

type PreparedArchive = {
  bytes: number;
  stream(): AsyncGenerator<Uint8Array>;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const blockSize = 512;
const defaultMaxEntries = 100_000;
const defaultMaxPax = 1024 * 1024;
// Export members carry no host metadata: owner read-write, everyone read, the epoch.
const exportMode = 0o644;
const exportMtime = 0;
export type ArchiveWriterLimits = {
  /** Maximum number of entries accepted by this writer. Defaults to 100,000. */
  maxEntries?: number;
  /** Maximum PAX metadata bytes per entry. Defaults to 1 MiB. */
  maxPaxMetadataBytes?: number;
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

function splitUstarPath(path: string): [string, string] | undefined {
  if (encoded(path).length <= 100) return [path, ""];
  for (let i = path.lastIndexOf("/", 155); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const name = path.slice(i + 1);
    if (encoded(name).length > 100) break;
    const prefix = path.slice(0, i);
    if (encoded(prefix).length <= 155 && encoded(name).length <= 100) return [name, prefix];
  }
  return undefined;
}

function paxRecord(key: string, value: string): Uint8Array {
  const body = `${key}=${value}\n`;
  const size = encoded(body).length;
  let length = size + 2;
  while (length !== size + String(length).length + 1) length = size + String(length).length + 1;
  return encoded(`${String(length)} ${body}`);
}

function header(
  name: string,
  prefix: string,
  typeFlag: string,
  mode: number,
  size: number,
  seconds: number,
  link: string,
): Uint8Array {
  const result = new Uint8Array(blockSize);
  const put = (offset: number, width: number, value: string): void => {
    const bytes = encoder.encode(value);
    if (bytes.length > width) throw new Error("Archive header field overflow");
    result.set(bytes, offset);
  };
  const number = (offset: number, length: number, value: number): void => {
    put(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  };
  put(0, 100, name);
  number(100, 8, mode);
  number(108, 8, 0);
  number(116, 8, 0);
  number(124, 12, size);
  number(136, 12, seconds);
  result.fill(32, 148, 156);
  put(156, 1, typeFlag);
  put(157, 100, link);
  put(257, 6, "ustar\0");
  put(263, 2, "00");
  put(345, 155, prefix);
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

function entryWire(paxSize: number, size: number): number {
  return blockSize + padded(size) + (paxSize > 0 ? blockSize + padded(paxSize) : 0);
}

type Prepared = {
  entry: ArchiveEntryInput;
  name: string;
  prefix: string;
  link: string;
  pax: Uint8Array[];
  paxSize: number;
  size: number;
  seconds: number;
};

function validateVariant(entry: ArchiveEntryInput): void {
  const variant: Record<string, unknown> = entry;
  if (variant["type"] === "file") {
    if (!(variant["data"] instanceof Uint8Array)) throw new Error("Invalid archive file data");
    return;
  }
  if (variant["type"] === "symlink") {
    if (typeof variant["link"] !== "string" || variant["link"].length === 0)
      throw new Error("Invalid archive symlink target");
    return;
  }
  if (variant["type"] !== "directory") throw new Error("Invalid archive entry type");
}

/** Checks the sync path grammar and strict UTF-8 byte order, returning the path's bytes. */
export function validatePath(path: string, previous: Uint8Array): Uint8Array {
  const pathBytes = encoded(path);
  if (
    path.includes("\\") ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    compare(previous, pathBytes) >= 0
  )
    throw new Error("Invalid archive path or order");
  return pathBytes;
}

function validateMetadata(entry: ArchiveEntryInput): void {
  if (
    !Number.isSafeInteger(entry.mode) ||
    entry.mode < 0 ||
    entry.mode > 0o777 ||
    !Number.isSafeInteger(entry.mtime) ||
    entry.mtime < 0
  )
    throw new Error("Invalid archive metadata");
}

function prepareEntry(entry: ArchiveEntryInput, maxPax: number): Prepared {
  const size = entry.type === "file" ? entry.data.length : 0;
  const link = entry.type === "symlink" ? entry.link : "";
  const linkBytes = encoded(link);
  const parts = splitUstarPath(entry.path);
  const seconds = Math.floor(entry.mtime / 1000);
  const pax: Uint8Array[] = [];
  if (parts === undefined) pax.push(paxRecord("path", entry.path));
  if (linkBytes.length > 100) pax.push(paxRecord("linkpath", link));
  if (entry.mtime % 1000 !== 0 || seconds > 0o77777777777)
    pax.push(
      paxRecord("mtime", `${String(seconds)}.${String(entry.mtime % 1000).padStart(3, "0")}`),
    );
  const paxSize = pax.reduce((sum, item) => sum + item.length, 0);
  if (paxSize > maxPax) throw new Error("Archive metadata limit exceeded");
  return {
    entry,
    name: parts?.[0] ?? "PaxEntry",
    prefix: parts?.[1] ?? "",
    link: linkBytes.length > 100 ? "" : link,
    pax,
    paxSize,
    size,
    seconds: seconds > 0o77777777777 ? 0 : seconds,
  };
}

function prepare(
  entries: readonly ArchiveEntryInput[],
  options: ArchiveWriterLimits,
): { items: Prepared[]; bytes: number } {
  const maxEntries = options.maxEntries ?? defaultMaxEntries;
  const maxPax = options.maxPaxMetadataBytes ?? defaultMaxPax;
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
  const items: Prepared[] = [];
  for (const entry of entries) {
    validateVariant(entry);
    previous = validatePath(entry.path, previous);
    validateMetadata(entry);
    const item = prepareEntry(entry, maxPax);
    wire += entryWire(item.paxSize, item.size);
    if (wire > MAX_TRANSFER_BYTES) throw new Error("Archive size limit exceeded");
    items.push(item);
  }
  return { items, bytes: wire };
}

function* paxChunks(pax: Uint8Array[], size: number): Generator<Uint8Array> {
  if (size === 0) return;
  yield header("PaxHeader", "", "x", 0, size, 0, "");
  yield* pax;
  if (padded(size) !== size) yield new Uint8Array(padded(size) - size);
}

function* chunks(entries: readonly Prepared[]): Generator<Uint8Array> {
  for (const item of entries) {
    yield* paxChunks(item.pax, item.paxSize);
    const type = item.entry.type === "file" ? "0" : item.entry.type === "directory" ? "5" : "2";
    yield header(item.name, item.prefix, type, item.entry.mode, item.size, item.seconds, item.link);
    if (item.entry.type === "file" && item.size > 0) yield item.entry.data;
    if (padded(item.size) !== item.size) yield new Uint8Array(padded(item.size) - item.size);
  }
  yield new Uint8Array(1024);
}

/**
 * Prepares an eager in-memory v1 archive: callers pass only the file bytes their sync plan needs, and
 * the complete transfer is bounded by `MAX_TRANSFER_BYTES`. Lazy byte providers are a planned follow-up
 * that will be added without breaking this eager form. Callers provide entries already strictly ordered by
 * UTF-8 bytes. The writer enforces sync path grammar, duplicate rejection, and entry, PAX metadata, and
 * transfer limits; the node enforces symlink confinement and denied filenames. Defaults mirror the
 * reference node quotas: 100,000 entries, 1 MiB of PAX metadata per entry, and the contract transfer cap.
 * Input buffers must not be mutated from preparation until all stream iteration finishes.
 */
export function prepareArchive(
  entries: readonly ArchiveEntryInput[],
  options: ArchiveWriterLimits = {},
): PreparedArchive {
  const prepared = prepare(entries, options);
  return {
    bytes: prepared.bytes,
    async *stream(): AsyncGenerator<Uint8Array> {
      for (const chunk of chunks(prepared.items)) {
        // Preserve a microtask boundary between chunks so large archives do not monopolize the consumer loop.
        yield await Promise.resolve(chunk);
      }
    },
  };
}

/**
 * Prepares the `export-read` body of section 10.3: regular-file members only, no directory or symlink
 * entries, mode 0644 and mtime 0 on every member, in the ascending UTF-8 byte order the selection
 * already has. The writer refuses an unsorted, duplicate or unsafe path rather than sorting, so the
 * member order is always the selection order. The bytes equal `prepareArchive` over the same files at
 * that fixed metadata, under its default limits.
 */
export function prepareExportArchive(files: readonly ExportArchiveFile[]): PreparedArchive {
  return prepareArchive(
    files.map(({ path, data }) => ({
      path,
      type: "file",
      mode: exportMode,
      mtime: exportMtime,
      data,
    })),
  );
}

/**
 * Returns the exact byte length `prepareExportArchive` would produce for members of these sizes,
 * including PAX records, block padding and the trailer, without their bytes. It applies the same path,
 * order, entry, metadata and transfer-cap checks, so a node can refuse an over-cap read before it opens
 * a file.
 */
export function exportArchiveBytes(members: readonly ExportArchiveMember[]): number {
  if (members.length > defaultMaxEntries) throw new Error("Archive entry limit exceeded");
  let previous: Uint8Array = new Uint8Array();
  let wire = 1024;
  for (const { path, size } of members) {
    previous = validatePath(path, previous);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid archive file size");
    // Fixed export metadata never needs a PAX mtime or linkpath record, only a long path does.
    const paxSize = splitUstarPath(path) === undefined ? paxRecord("path", path).length : 0;
    if (paxSize > defaultMaxPax) throw new Error("Archive metadata limit exceeded");
    wire += entryWire(paxSize, size);
    if (wire > MAX_TRANSFER_BYTES) throw new Error("Archive size limit exceeded");
  }
  return wire;
}

/**
 * The blocks `prepareExportArchive` writes ahead of a member's data: the PAX header and its padded
 * path record when the path does not fit the ustar fields, then the member's ustar header. A reader
 * compares these with what it received, so it accepts only the bytes this writer produces.
 */
export function exportMemberHeaders(
  path: string,
  size: number,
): { pax: Uint8Array; header: Uint8Array } {
  const parts = splitUstarPath(path);
  const record = parts === undefined ? [paxRecord("path", path)] : [];
  const paxSize = record.reduce((sum, item) => sum + item.length, 0);
  const pax = new Uint8Array(paxSize > 0 ? blockSize + padded(paxSize) : 0);
  let offset = 0;
  for (const chunk of paxChunks(record, paxSize)) {
    pax.set(chunk, offset);
    offset += chunk.length;
  }
  const [name, prefix] = parts ?? ["PaxEntry", ""];
  return { pax, header: header(name, prefix, "0", exportMode, size, exportMtime, "") };
}
