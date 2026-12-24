import { hasNoCredentialContent, isDeniedFileBasename, workspacePath } from "@cell/contract";

import {
  type GitImportLimits,
  GitImportRefusal,
  type GitImportRefusalReason,
  type GitObjectFormat,
} from "./git-bundle.js";

export interface GitTreeRow {
  readonly path: string;
  readonly kind: "file" | "executable" | "symlink" | "directory";
  readonly oid: string;
  readonly size: number;
}

export type ImportedEntry =
  | { readonly path: string; readonly type: "directory" }
  | {
      readonly path: string;
      readonly type: "file";
      readonly mode: number;
      readonly data: Uint8Array;
    }
  | { readonly path: string; readonly type: "symlink"; readonly link: string };

const NUL = 0x00;
const LF = 0x0a;
const MAX_LINK_HOPS = 40;
const MAX_LINK_BYTES = 4096;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function refuse(reason: GitImportRefusalReason): never {
  throw new GitImportRefusal(reason);
}

function decode(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    return refuse("unsafe-entry");
  }
}

// The HFS+ ignorable code points Git itself strips when it protects `.git` (core.protectHFS).
const hfsIgnorable = new Set([
  0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c,
  0x206d, 0x206e, 0x206f, 0xfeff,
]);

/** C0, DEL and C1 controls never name a workspace entry or a link target. */
function hasControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** Folds the HFS+ and NTFS spellings that a checkout could resolve to `.git` or `node_modules`. */
export function isProtectedComponent(component: string): boolean {
  const folded = component
    .split("")
    .filter((char) => !hfsIgnorable.has(char.charCodeAt(0)))
    .join("")
    .replace(/[. ]+$/u, "")
    .toLowerCase();
  return (
    folded === ".git" ||
    folded === "git~1" ||
    folded.startsWith(".git:") ||
    folded === "node_modules" ||
    folded === ".gitmodules" ||
    folded === "gitmod~1"
  );
}

function checkPath(path: string, limits: GitImportLimits): void {
  if (Buffer.byteLength(path) > limits.maxPathBytes) refuse("unsafe-entry");
  if (hasControl(path) || !workspacePath.safeParse(path).success) refuse("unsafe-entry");
  if (path.split("/").some(isProtectedComponent)) refuse("denied-path");
}

// Raw tree modes exactly as Git writes them. `git ls-tree` canonicalises a mode such as 100664 or
// 040000 when it prints it, so the walk reads raw tree objects and never trusts a listing.
// A Map, so a mode spelled as an Object.prototype key never finds an inherited value.
const kinds: ReadonlyMap<string, GitTreeRow["kind"]> = new Map([
  ["100644", "file"],
  ["100755", "executable"],
  ["120000", "symlink"],
  ["40000", "directory"],
]);

export interface GitObject {
  readonly type: string;
  readonly data: Uint8Array;
}

/** Parses `git cat-file --batch` output; a missing object or a malformed record fails integrity. */
export function parseObjectBatch(
  bytes: Uint8Array,
  format: GitObjectFormat,
): Map<string, GitObject> {
  const objects = new Map<string, GitObject>();
  const header = /^([0-9a-f]{40}|[0-9a-f]{64}) (commit|tree|blob) (\d+)$/;
  let start = 0;
  while (start < bytes.byteLength) {
    const newline = bytes.indexOf(LF, start);
    if (newline === -1) refuse("integrity");
    const match = header.exec(decode(bytes.subarray(start, newline)));
    if (match === null || match[1]?.length !== hexLength(format)) refuse("integrity");
    const size = Number(match[3]);
    const dataEnd = newline + 1 + size;
    if (!Number.isSafeInteger(size) || bytes[dataEnd] !== LF) refuse("integrity");
    objects.set(match[1], { type: match[2] ?? "", data: bytes.slice(newline + 1, dataEnd) });
    start = dataEnd + 1;
  }
  return objects;
}

function hexLength(format: GitObjectFormat): number {
  return format === "sha256" ? 64 : 40;
}

function object(objects: ReadonlyMap<string, GitObject>, oid: string, type: string): Uint8Array {
  const found = objects.get(oid);
  if (found?.type !== type) refuse("integrity");
  return found.data;
}

function rootTree(
  objects: ReadonlyMap<string, GitObject>,
  head: string,
  format: GitObjectFormat,
): string {
  const commit = object(objects, head, "commit");
  const newline = commit.indexOf(LF);
  const match = /^tree ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(
    decode(commit.subarray(0, Math.max(newline, 0))),
  );
  if (match === null || match[1]?.length !== hexLength(format)) refuse("integrity");
  return match[1];
}

interface RawTreeEntry {
  readonly mode: string;
  readonly name: string;
  readonly oid: string;
}

function rawTree(data: Uint8Array, format: GitObjectFormat): RawTreeEntry[] {
  const entries: RawTreeEntry[] = [];
  const hashBytes = hexLength(format) / 2;
  let start = 0;
  while (start < data.byteLength) {
    const space = data.indexOf(0x20, start);
    const nul = data.indexOf(NUL, space + 1);
    if (space === -1 || nul === -1 || nul + 1 + hashBytes > data.byteLength) refuse("integrity");
    const mode = decode(data.subarray(start, space));
    const name = decode(data.subarray(space + 1, nul));
    const oid = Buffer.from(data.subarray(nul + 1, nul + 1 + hashBytes)).toString("hex");
    entries.push({ mode, name, oid });
    start = nul + 1 + hashBytes;
  }
  return entries;
}

interface Walk {
  readonly objects: ReadonlyMap<string, GitObject>;
  readonly format: GitObjectFormat;
  readonly limits: GitImportLimits;
  readonly rows: GitTreeRow[];
  readonly paths: Set<string>;
  expanded: number;
}

function entryRow(entry: RawTreeEntry, prefix: string, walk: Walk): GitTreeRow {
  // Gitlinks (160000), zero-padded or unusual modes and every other type are refused.
  const kind = kinds.get(entry.mode);
  if (kind === undefined || entry.name.includes("/")) refuse("unsafe-entry");
  const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
  checkPath(path, walk.limits);
  if (walk.paths.has(path)) refuse("unsafe-entry");
  walk.paths.add(path);
  if (kind !== "directory" && kind !== "symlink" && isDeniedFileBasename(path))
    refuse("denied-path");
  const size = kind === "directory" ? 0 : object(walk.objects, entry.oid, "blob").byteLength;
  if (size > walk.limits.maxBlobBytes) refuse("oversized");
  walk.expanded += size;
  return { path, kind, oid: entry.oid, size };
}

function walkTree(oid: string, prefix: string, walk: Walk): void {
  for (const entry of rawTree(object(walk.objects, oid, "tree"), walk.format)) {
    const row = entryRow(entry, prefix, walk);
    walk.rows.push(row);
    if (walk.rows.length > walk.limits.maxEntries || walk.expanded > walk.limits.maxExpandedBytes)
      refuse("oversized");
    if (row.kind === "directory") walkTree(row.oid, row.path, walk);
  }
}

/**
 * Walks the head commit's raw tree objects from a cat-file batch and applies the checkout policy
 * to every entry. Rows come out in depth-first tree order; a repeated subtree counts each time.
 */
export function treeRows(
  objects: ReadonlyMap<string, GitObject>,
  head: string,
  format: GitObjectFormat,
  limits: GitImportLimits,
): GitTreeRow[] {
  const walk: Walk = { objects, format, limits, rows: [], paths: new Set(), expanded: 0 };
  walkTree(rootTree(objects, head, format), "", walk);
  return walk.rows;
}

type LinkWalk = { readonly links: ReadonlyMap<string, string>; hops: number };

function stepLink(resolved: string[], part: string, walk: LinkWalk): boolean {
  if (part === "" || part === ".") return true;
  if (part === "..") return resolved.pop() !== undefined;
  if (isProtectedComponent(part)) return false;
  resolved.push(part);
  const at = resolved.join("/");
  const next = walk.links.get(at);
  if (next === undefined) return true;
  walk.hops += 1;
  if (walk.hops > MAX_LINK_HOPS) return false;
  const target = resolveLink(at, next, walk);
  if (target === undefined) return false;
  resolved.splice(0, resolved.length, ...target);
  return true;
}

/**
 * Resolves `link`, read at `path`, through the imported tree's own links exactly as the kernel
 * would; undefined when it leaves the root, crosses a protected component or does not settle.
 */
function resolveLink(path: string, link: string, walk: LinkWalk): string[] | undefined {
  if (link.startsWith("/")) return undefined;
  const resolved = path.split("/").slice(0, -1);
  for (const part of link.split("/")) if (!stepLink(resolved, part, walk)) return undefined;
  return resolved;
}

function linkTarget(data: Uint8Array): string {
  if (data.byteLength === 0 || data.byteLength > MAX_LINK_BYTES) refuse("unsafe-entry");
  const link = decode(data);
  if (hasControl(link) || link.includes("\\")) refuse("unsafe-entry");
  if (!hasNoCredentialContent(link)) refuse("secret-content");
  return link;
}

function blobFor(row: GitTreeRow, objects: ReadonlyMap<string, GitObject>): Uint8Array {
  const data = object(objects, row.oid, "blob");
  if (data.byteLength !== row.size) refuse("integrity");
  return data;
}

/** Joins validated rows with their blobs and refuses any link that escapes or reaches `.git`. */
export function importedEntries(
  rows: readonly GitTreeRow[],
  objects: ReadonlyMap<string, GitObject>,
): ImportedEntry[] {
  const entries: ImportedEntry[] = [];
  const links = new Map<string, string>();
  for (const row of rows) {
    if (row.kind === "directory") {
      entries.push({ path: row.path, type: "directory" });
      continue;
    }
    const data = blobFor(row, objects);
    if (row.kind === "symlink") {
      const link = linkTarget(data);
      links.set(row.path, link);
      entries.push({ path: row.path, type: "symlink", link });
      continue;
    }
    if (!hasNoCredentialContent(data)) refuse("secret-content");
    entries.push({ path: row.path, type: "file", mode: row.kind === "file" ? 0o644 : 0o755, data });
  }
  for (const [path, link] of links)
    if (resolveLink(path, link, { links, hops: 0 }) === undefined) refuse("unsafe-entry");
  return entries;
}
