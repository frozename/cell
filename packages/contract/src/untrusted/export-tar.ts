import { exportMemberHeaders, validatePath } from "../archive/pax-writer.js";
import { EXPORT_MAX_BYTES, EXPORT_MAX_FILES } from "../transfer.js";
import { Sha256 } from "./sha256.js";

/** Why a body is not an export tar; every reason refuses the whole body. */
export type ExportTarRefusal =
  "truncated" | "stalled" | "trailing" | "header" | "type" | "pax" | "path" | "padding" | "limit";

export type ExportTarMember = { path: string; size: number; sha256: string };

export type ExportTarReadOptions = {
  /** Largest tar body accepted, trailer included. Defaults to `EXPORT_MAX_BYTES`. */
  maxBytes?: number;
  /** Most members accepted. Defaults to `EXPORT_MAX_FILES`. */
  maxFiles?: number;
  /** Takes each member's bytes in order. A chunk is valid only until the call returns. */
  onData?: (path: string, chunk: Uint8Array) => void | Promise<void>;
};

export class ExportTarError extends Error {
  readonly reason: ExportTarRefusal;

  constructor(reason: ExportTarRefusal) {
    super(`Not an export tar: ${reason}`);
    this.name = "ExportTarError";
    this.reason = reason;
  }
}

const blockSize = 512;
const trailerSize = 2 * blockSize;
// A PAX record for the longest workspace path, 4095 bytes, takes 4106 bytes, so nine blocks
// hold any record the export writer emits; a larger claimed size is refused before it is read.
const maxPaxBytes = 9 * blockSize;
// A source that keeps yielding empty chunks makes no progress; more than this many in a row refuses.
const maxEmptyChunks = 1024;
const space = 0x20;
const newline = 0x0a;
const pathKey = new TextEncoder().encode("path=");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function refuse(reason: ExportTarRefusal): never {
  throw new ExportTarError(reason);
}

function padding(size: number): number {
  return (blockSize - (size % blockSize)) % blockSize;
}

function zero(bytes: Uint8Array): boolean {
  return bytes.every((byte) => byte === 0);
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function text(bytes: Uint8Array, reason: ExportTarRefusal): string {
  try {
    return decoder.decode(bytes);
  } catch {
    return refuse(reason);
  }
}

function name(block: Uint8Array, offset: number, width: number): string {
  const field = block.subarray(offset, offset + width);
  const end = field.indexOf(0);
  return text(end < 0 ? field : field.subarray(0, end), "path");
}

// The writer stores every number as eleven octal digits and a NUL; anything else differs from it.
// The NUL is also pinned by the later comparison with the writer's header, so checking it here is
// defence in depth: it keeps the parsed size to exactly the digits the writer wrote.
function size(block: Uint8Array): number {
  const digits = text(block.subarray(124, 136), "header");
  if (!/^[0-7]{11}\0$/u.test(digits)) refuse("header");
  return Number.parseInt(digits, 8);
}

/** Pulls exact byte counts from the body, holding at most one source chunk and one header run. */
class Body {
  private readonly source: AsyncIterator<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array();
  private offset = 0;
  private done = false;
  consumed = 0;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.source = source[Symbol.asyncIterator]();
  }

  async take(count: number): Promise<Uint8Array> {
    const result = new Uint8Array(count);
    let filled = 0;
    await this.pass(count, (piece) => {
      result.set(piece, filled);
      filled += piece.length;
    });
    return result;
  }

  async pass(count: number, sink: (piece: Uint8Array) => void | Promise<void>): Promise<void> {
    for (let left = count; left > 0;) {
      if (!(await this.fill())) refuse("truncated");
      const piece = this.chunk.subarray(this.offset, this.offset + left);
      this.offset += piece.length;
      this.consumed += piece.length;
      left -= piece.length;
      await sink(piece);
    }
  }

  async ended(): Promise<boolean> {
    return !(await this.fill());
  }

  // A refused or failed body leaves the source mid-stream; returning it runs its cleanup, such as
  // a generator's finally block or a network reader's cancel.
  async close(): Promise<void> {
    if (!this.done) await this.source.return?.();
  }

  private async fill(): Promise<boolean> {
    for (let empty = 0; this.offset === this.chunk.length; empty += 1) {
      if (empty > maxEmptyChunks) refuse("stalled");
      const next = await this.source.next();
      if (next.done === true) {
        this.done = true;
        return false;
      }
      this.chunk = next.value;
      this.offset = 0;
    }
    return true;
  }
}

// A record is `<length> path=<value>\n`, where the decimal length counts the whole record in bytes.
// The value may hold a newline, so the record is cut at its length, never at the first newline.
// Only the length prefix decides what is read; the framing checks after it are defence in depth,
// because comparing with the writer's blocks refuses any record they would let through as "pax".
function firstPathRecord(records: Uint8Array): string {
  const digitsEnd = records.indexOf(space);
  const digits = text(records.subarray(0, Math.max(digitsEnd, 0)), "pax");
  if (!/^[1-9][0-9]*$/u.test(digits)) refuse("pax");
  const length = Number.parseInt(digits, 10);
  const valueStart = digitsEnd + 1 + pathKey.length;
  const framed =
    length > valueStart &&
    length <= records.length &&
    records[length - 1] === newline &&
    same(records.subarray(digitsEnd + 1, valueStart), pathKey);
  if (!framed) refuse("pax");
  return text(records.subarray(valueStart, length - 1), "pax");
}

async function paxPath(body: Body, block: Uint8Array): Promise<{ path: string; pax: Uint8Array }> {
  // A zero size needs no check of its own: it has no record, so the record parse refuses it.
  const paxSize = size(block);
  if (paxSize > maxPaxBytes) refuse("pax");
  const records = await body.take(paxSize + padding(paxSize));
  if (!zero(records.subarray(paxSize))) refuse("padding");
  // Only the first record's value is taken; comparing with the writer's blocks refuses the rest.
  const path = firstPathRecord(records.subarray(0, paxSize));
  return { path, pax: new Uint8Array([...block, ...records]) };
}

type Header = { path: string; size: number; pax: Uint8Array; header: Uint8Array };

function entry(path: string, pax: Uint8Array, header: Uint8Array): Header {
  if (header[156] === 0x78) refuse("pax");
  if (header[156] !== 0x30) refuse("type");
  return { path, size: size(header), pax, header };
}

async function readHeader(body: Body, first: Uint8Array): Promise<Header> {
  if (first[156] !== 0x78) {
    const prefix = name(first, 345, 155);
    const path = prefix === "" ? name(first, 0, 100) : `${prefix}/${name(first, 0, 100)}`;
    return entry(path, new Uint8Array(), first);
  }
  const { path, pax } = await paxPath(body, first);
  return entry(path, pax, await body.take(blockSize));
}

function checkHeader(read: Header): void {
  const expected = exportMemberHeaders(read.path, read.size);
  if (!same(read.pax, expected.pax)) refuse("pax");
  if (!same(read.header, expected.header)) refuse("header");
}

function acceptPath(path: string, previous: Uint8Array): Uint8Array {
  try {
    return validatePath(path, previous);
  } catch {
    return refuse("path");
  }
}

function limit(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 0) throw new RangeError("Invalid export tar limit");
  return result;
}

async function readMember(
  body: Body,
  read: Header,
  onData: ExportTarReadOptions["onData"],
): Promise<ExportTarMember> {
  const hash = new Sha256();
  await body.pass(read.size, async (piece) => {
    hash.update(piece);
    await onData?.(read.path, piece);
  });
  if (!zero(await body.take(padding(read.size)))) refuse("padding");
  return { path: read.path, size: read.size, sha256: hash.digest() };
}

async function readTrailer(body: Body): Promise<void> {
  if (!zero(await body.take(blockSize))) refuse("trailing");
  if (!(await body.ended())) refuse("trailing");
}

async function readMembers(
  body: Body,
  maxBytes: number,
  maxFiles: number,
  onData: ExportTarReadOptions["onData"],
): Promise<ExportTarMember[]> {
  const members: ExportTarMember[] = [];
  let previous: Uint8Array = new Uint8Array();
  for (let block = await body.take(blockSize); !zero(block); block = await body.take(blockSize)) {
    const read = await readHeader(body, block);
    previous = acceptPath(read.path, previous);
    checkHeader(read);
    const end = body.consumed + read.size + padding(read.size) + trailerSize;
    if (members.length === maxFiles || end > maxBytes) refuse("limit");
    members.push(await readMember(body, read, onData));
  }
  // The first trailer block is already read. A member's check counted the trailer, but an empty
  // selection has no member, so the trailer is compared with the byte cap here.
  if (body.consumed + blockSize > maxBytes) refuse("limit");
  await readTrailer(body);
  return members;
}

/**
 * Reads an `export-read` tar body (section 10.3) as untrusted input and accepts only the bytes
 * `prepareExportArchive` writes: regular-file members with its fixed metadata, a PAX path record
 * only where the ustar fields cannot hold the path, strictly ascending paths, zero padding, the
 * two-block trailer and nothing after it. Members come back in body order with the SHA-256 of
 * their bytes, which stream through `onData` without being held. It refuses the whole body with
 * an `ExportTarError` on any difference, before reading a member that would cross a limit. The
 * source must make progress: more than 1024 empty chunks in a row refuse the body as `stalled`.
 * When it refuses or `onData` throws, it returns the source's iterator before rethrowing, and a
 * failure of that return is dropped so the original error reaches the caller. It never returns a
 * source that has already ended.
 *
 * It checks only the sync path grammar and the byte order the writer enforces; it does not confine
 * paths to the export grammar, the export directory or the selection. Section 10.3 leaves that to
 * the client: check every member's path, size and SHA-256 against the plan before using any of it.
 */
export async function readExportTar(
  source: AsyncIterable<Uint8Array>,
  options: ExportTarReadOptions = {},
): Promise<ExportTarMember[]> {
  const maxBytes = limit(options.maxBytes, EXPORT_MAX_BYTES);
  const maxFiles = limit(options.maxFiles, EXPORT_MAX_FILES);
  const body = new Body(source);
  let members: ExportTarMember[];
  try {
    members = await readMembers(body, maxBytes, maxFiles, options.onData);
  } catch (error) {
    // The refusal or the sink's error is what the caller needs; a cleanup that also fails, such as
    // a network reader whose cancel rejects, must not replace it.
    await body.close().catch(() => undefined);
    throw error;
  }
  await body.close();
  return members;
}
