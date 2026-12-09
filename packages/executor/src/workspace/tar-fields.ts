import { paxMilliseconds } from "./mtime.js";
import { SyncReject } from "./sync.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

export function invalid(): never {
  throw new SyncReject();
}

export function text(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    return invalid();
  }
}

export function field(block: Uint8Array, start: number, length: number): string {
  const bytes = block.subarray(start, start + length);
  const end = bytes.indexOf(0);
  if (end >= 0 && bytes.subarray(end).some((byte) => byte !== 0)) invalid();
  return text(end < 0 ? bytes : bytes.subarray(0, end));
}

export function octal(block: Uint8Array, start: number, length: number): number {
  const value = text(block.subarray(start, start + length))
    .replaceAll("\0", " ")
    .trim();
  if (!/^[0-7]+$/u.test(value)) invalid();
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number)) invalid();
  return number;
}

export function header(block: Uint8Array): void {
  const stored = octal(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : (block[i] ?? 0);
  if (sum !== stored || field(block, 257, 6) !== "ustar" || field(block, 263, 2) !== "00")
    invalid();
}

export function pathName(value: string, directory: boolean): string {
  const path = directory && value.endsWith("/") ? value.slice(0, -1) : value;
  if (
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((p) => !p || p === "." || p === "..")
  )
    invalid();
  return path;
}

export function timestamp(value: string): string {
  try {
    const seconds = value.split(".", 1)[0] ?? "";
    if (seconds.length > 32) invalid();
    const milliseconds = paxMilliseconds(value);
    if (milliseconds < 0n || milliseconds > BigInt(Number.MAX_SAFE_INTEGER)) invalid();
    return value;
  } catch {
    return invalid();
  }
}

const paxKeys = new Set([
  "path",
  "linkpath",
  "size",
  "mtime",
  "atime",
  "ctime",
  "uid",
  "gid",
  "uname",
  "gname",
]);

function validRecord(key: string, records: Map<string, string>): void {
  if (!paxKeys.has(key) || records.has(key)) invalid();
}

export function pax(bytes: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    let space = offset;
    while (space < bytes.length && bytes[space] !== 32) space += 1;
    const digits = text(bytes.subarray(offset, space));
    if (!/^[1-9][0-9]*$/u.test(digits)) invalid();
    const length = Number(digits);
    const end = offset + length;
    if (
      !Number.isSafeInteger(length) ||
      end > bytes.length ||
      end <= space + 2 ||
      bytes[end - 1] !== 10
    )
      invalid();
    const record = text(bytes.subarray(space + 1, end - 1));
    const equals = record.indexOf("=");
    if (equals <= 0) invalid();
    const key = record.slice(0, equals);
    validRecord(key, records);
    const value = record.slice(equals + 1);
    if (value.includes("\0")) invalid();
    records.set(key, value);
    offset = end;
  }
  return records;
}

export function decimal(value: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) invalid();
  const number = Number(value);
  if (!Number.isSafeInteger(number)) invalid();
  return number;
}
