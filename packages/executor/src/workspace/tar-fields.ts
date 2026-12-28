import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import type { WorkPacer } from "./work-pacer.js";

import { maxTimestampLength, paxMilliseconds } from "./mtime.js";
import { SyncReject } from "./sync-errors.js";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function rejectMalformedTar(): never {
  throw new SyncReject();
}

export function text(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    return rejectMalformedTar();
  }
}

export function field(block: Uint8Array, start: number, length: number): string {
  const bytes = block.subarray(start, start + length);
  const end = bytes.indexOf(0);
  if (end >= 0 && bytes.subarray(end).some((byte) => byte !== 0)) rejectMalformedTar();
  return text(end < 0 ? bytes : bytes.subarray(0, end));
}

export function octal(block: Uint8Array, start: number, length: 8 | 12): number {
  const value = text(block.subarray(start, start + length))
    .replaceAll("\0", " ")
    .trim();
  if (!/^[0-7]+$/u.test(value)) rejectMalformedTar();
  return Number.parseInt(value, 8);
}

export function validateHeader(block: Uint8Array): void {
  const stored = octal(block, 148, 8);
  let sum = 0;
  for (const [offset, byte] of block.entries()) sum += offset >= 148 && offset < 156 ? 32 : byte;
  if (sum !== stored || field(block, 257, 6) !== "ustar" || field(block, 263, 2) !== "00")
    rejectMalformedTar();
}

export function pathName(value: string, directory: boolean): string {
  const path = directory && value.endsWith("/") ? value.slice(0, -1) : value;
  if (path.includes("\\") || path.split("/").some((p) => !p || p === "." || p === ".."))
    rejectMalformedTar();
  return path;
}

export function validateTimestamp(value: string): string {
  try {
    const point = value.indexOf(".");
    if ((point < 0 ? value.length : point) > 32) rejectMalformedTar();
    const milliseconds = paxMilliseconds(value);
    if (milliseconds < 0n || milliseconds > BigInt(Number.MAX_SAFE_INTEGER)) rejectMalformedTar();
    return value;
  } catch {
    return rejectMalformedTar();
  }
}

// Only these overrides affect the decoded entry. Ignore recognized ancillary PAX metadata
// rather than carrying it into the applier, and never guess how an unknown extension works.
// The limits are in bytes. A global record applies to every later entry, so its value is refused
// where the record is read, once, and not at each entry that would parse it again. The path and
// link limits are those of a workspace manifest; a directory's path may add a slash.
const maxPathBytes = 4095;
const maxSizeDigits = String(Number.MAX_SAFE_INTEGER).length;
const paxOverrides: ReadonlyMap<string, number> = new Map([
  ["path", maxPathBytes + 1],
  ["linkpath", maxPathBytes],
  ["size", maxSizeDigits],
  ["mtime", maxTimestampLength],
]);
const ignoredPaxKeys = new Set([
  "atime",
  "ctime",
  "uid",
  "gid",
  "uname",
  "gname",
  "comment",
  "charset",
  "hdrcharset",
  "LIBARCHIVE.creationtime",
  "SCHILY.acl.access",
  "SCHILY.acl.ace",
  "SCHILY.acl.default",
  "SCHILY.dev",
  "SCHILY.fflags",
  "SCHILY.ino",
  "SCHILY.nlink",
]);

const xattrPrefixes = ["LIBARCHIVE.xattr.", "SCHILY.xattr."];

function readPaxRecord(
  record: Uint8Array,
  seen: KeyedSet<string>,
  overrides: KeyedMap<string, string>,
): void {
  const equals = record.indexOf(61);
  if (equals <= 0) rejectMalformedTar();
  const key = text(record.subarray(0, equals));
  if (seen.has(key) || key.includes("\0") || key.includes("\n")) rejectMalformedTar();
  seen.add(key);
  // xattr values can contain binary data, which has no meaning in this profile.
  if (xattrPrefixes.some((prefix) => key.startsWith(prefix) && key.length > prefix.length)) return;
  const limit = paxOverrides.get(key);
  if (limit === undefined && !ignoredPaxKeys.has(key)) rejectMalformedTar();
  const bytes = record.subarray(equals + 1);
  if (limit !== undefined && bytes.length > limit) rejectMalformedTar();
  const value = text(bytes);
  if (value.includes("\0")) rejectMalformedTar();
  if (limit !== undefined) overrides.set(key, value);
}

export async function pax(
  bytes: Uint8Array,
  pacer: WorkPacer,
): Promise<ReadonlyMap<string, string>> {
  const overrides = new KeyedMap<string, string>();
  const seen = new KeyedSet<string>();
  let offset = 0;
  while (offset < bytes.length) {
    let space = offset;
    while (space < bytes.length && bytes[space] !== 32) space += 1;
    const digits = text(bytes.subarray(offset, space));
    if (!/^[1-9][0-9]*$/u.test(digits)) rejectMalformedTar();
    const length = Number(digits);
    const end = offset + length;
    if (
      !Number.isSafeInteger(length) ||
      end > bytes.length ||
      end <= space + 2 ||
      bytes[end - 1] !== 10
    )
      rejectMalformedTar();
    readPaxRecord(bytes.subarray(space + 1, end - 1), seen, overrides);
    await pacer.spend(length);
    offset = end;
  }
  return overrides;
}

export function decimal(value: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) rejectMalformedTar();
  const number = Number(value);
  if (!Number.isSafeInteger(number)) rejectMalformedTar();
  return number;
}
