import { MAX_TRANSFER_BYTES } from "@cell/contract";

/** The single ref a `git-in` bundle may advertise (sandbox-v1 section 4.5). */
export const GIT_IN_REF = "refs/cell/git-in";

export type GitImportRefusalReason =
  | "bundle-header"
  | "bundle-capability"
  | "bundle-prerequisite"
  | "bundle-ref"
  | "pack-header"
  | "oversized"
  | "resource-limit"
  | "integrity"
  | "unsafe-entry"
  | "denied-path"
  | "secret-content";

export class GitImportRefusal extends Error {
  readonly reason: GitImportRefusalReason;

  constructor(reason: GitImportRefusalReason) {
    super("Git bundle refused: " + reason);
    this.reason = reason;
    this.name = "GitImportRefusal";
  }
}

export interface GitImportLimits {
  readonly maxBundleBytes: number;
  readonly maxHeaderBytes: number;
  readonly maxObjects: number;
  readonly maxEntries: number;
  readonly maxBlobBytes: number;
  readonly maxExpandedBytes: number;
  readonly maxPathBytes: number;
  /** The length of every entry's full path added up; the later path checks read all of it. */
  readonly maxTotalPathBytes: number;
}

export const DEFAULT_GIT_IMPORT_LIMITS: GitImportLimits = Object.freeze({
  maxBundleBytes: MAX_TRANSFER_BYTES,
  maxHeaderBytes: 65_536,
  maxObjects: 1_000_000,
  maxEntries: 100_000,
  maxBlobBytes: 64 * 1024 * 1024,
  maxExpandedBytes: MAX_TRANSFER_BYTES,
  // The contract's own path limit: the walk holds only each name to the contract's path rules.
  maxPathBytes: 4095,
  maxTotalPathBytes: 16 * 1024 * 1024,
});

export type GitObjectFormat = "sha1" | "sha256";

export interface ParsedGitBundle {
  readonly format: GitObjectFormat;
  readonly head: string;
  readonly pack: Uint8Array;
  readonly objects: number;
}

const LF = 0x0a;
const hexLength: Readonly<Record<GitObjectFormat, number>> = { sha1: 40, sha256: 64 };

function refuse(reason: GitImportRefusalReason): never {
  throw new GitImportRefusal(reason);
}

/** Header lines are printable ASCII only: control bytes, CR and non-ASCII ref names never parse. */
function headerLine(bytes: Uint8Array, start: number, end: number): string {
  let line = "";
  for (let index = start; index < end; index += 1) {
    const byte = bytes[index] ?? 0;
    if (byte < 0x20 || byte > 0x7e) refuse("bundle-header");
    line += String.fromCharCode(byte);
  }
  return line;
}

function headerLines(bytes: Uint8Array, limits: GitImportLimits): { lines: string[]; end: number } {
  const lines: string[] = [];
  let start = 0;
  for (;;) {
    const newline = bytes.indexOf(LF, start);
    if (newline === -1 || newline >= limits.maxHeaderBytes) refuse("bundle-header");
    if (newline === start) return { lines, end: newline + 1 };
    lines.push(headerLine(bytes, start, newline));
    start = newline + 1;
  }
}

function capabilities(
  lines: readonly string[],
  version: string,
): { format: GitObjectFormat; next: number } {
  let format: GitObjectFormat | undefined;
  let next = 1;
  for (; next < lines.length && (lines[next] ?? "").startsWith("@"); next += 1) {
    const match = /^@object-format=(sha1|sha256)$/.exec(lines[next] ?? "");
    if (version !== "v3" || match === null || format !== undefined) refuse("bundle-capability");
    format = match[1] === "sha256" ? "sha256" : "sha1";
  }
  return { format: format ?? "sha1", next };
}

function singleRef(lines: readonly string[], from: number, format: GitObjectFormat): string {
  const refs: string[] = [];
  for (const line of lines.slice(from)) {
    if (line.startsWith("-")) refuse("bundle-prerequisite");
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (.+)$/.exec(line);
    if (match === null || match[1]?.length !== hexLength[format] || match[2] !== GIT_IN_REF)
      refuse("bundle-ref");
    refs.push(match[1]);
  }
  if (refs.length !== 1) refuse("bundle-ref");
  return refs[0] ?? "";
}

function packHeader(pack: Uint8Array, format: GitObjectFormat, limits: GitImportLimits): number {
  if (pack.byteLength < 12 + hexLength[format] / 2) refuse("pack-header");
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  const magic = String.fromCharCode(pack[0] ?? 0, pack[1] ?? 0, pack[2] ?? 0, pack[3] ?? 0);
  const version = view.getUint32(4);
  const objects = view.getUint32(8);
  // A commit always brings at least its tree, so fewer than two objects cannot carry a head.
  if (magic !== "PACK" || (version !== 2 && version !== 3) || objects < 2) refuse("pack-header");
  if (objects > limits.maxObjects) refuse("oversized");
  return objects;
}

/**
 * Parses a `git-in` body without running Git: the signature, an optional v3 object-format
 * capability, no prerequisites, exactly one ref named GIT_IN_REF at `head`, then a pack header
 * within the object bound. Anything else is refused before any process sees the bytes.
 */
export function parseGitBundle(
  bytes: Uint8Array,
  head: string,
  limits: GitImportLimits,
): ParsedGitBundle {
  if (bytes.byteLength > limits.maxBundleBytes) refuse("oversized");
  const { lines, end } = headerLines(bytes, limits);
  const signature = /^# (v2|v3) git bundle$/.exec(lines[0] ?? "");
  if (signature === null) refuse("bundle-header");
  const { format, next } = capabilities(lines, signature[1] ?? "");
  const oid = singleRef(lines, next, format);
  if (oid !== head) refuse("bundle-ref");
  const pack = bytes.subarray(end);
  return { format, head: oid, pack, objects: packHeader(pack, format, limits) };
}
