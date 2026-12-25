import type { WorkPacer } from "@cell/executor";

import {
  hasNoCredentialContent,
  hasNoCredentialContentPaced,
  isDeniedFileBasename,
  workspacePath,
} from "@cell/contract";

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
/** Total link resolution work per tree; a typical tree's links use a small fraction of it. */
const MAX_LINK_STEPS = 4 * 1024 * 1024;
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
    /^gitmod~[1-4]$/u.test(folded) ||
    isHashedShortName(folded, "gi7eba")
  );
}

/**
 * The fallback NTFS short name Git also protects: up to six characters of the hashed prefix, a
 * tilde and a number, eight characters in all.
 */
function isHashedShortName(folded: string, prefix: string): boolean {
  const match = /^([^~]{0,6})~[1-9][0-9]*$/u.exec(folded);
  return folded.length === 8 && match !== null && prefix.startsWith(match[1] ?? "~");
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
    objects.set(match[1], { type: match[2] ?? "", data: bytes.subarray(newline + 1, dataEnd) });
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

const MODE_BYTES = 6;

/**
 * Reads a tree object one entry at a time, so an object far larger than the entry allowance costs
 * no more than the entries the walk takes from it. A mode or name longer than any the walk
 * accepts is refused before its text is built.
 */
function* rawTree(
  data: Uint8Array,
  format: GitObjectFormat,
  maxNameBytes: number,
): Generator<RawTreeEntry, void, undefined> {
  const hashBytes = hexLength(format) / 2;
  let start = 0;
  while (start < data.byteLength) {
    const space = data.indexOf(0x20, start);
    const nul = data.indexOf(NUL, space + 1);
    if (space === -1 || nul === -1 || nul + 1 + hashBytes > data.byteLength) refuse("integrity");
    if (space - start > MODE_BYTES || nul - space - 1 > maxNameBytes) refuse("unsafe-entry");
    const mode = decode(data.subarray(start, space));
    const name = decode(data.subarray(space + 1, nul));
    const oid = Buffer.from(data.subarray(nul + 1, nul + 1 + hashBytes)).toString("hex");
    yield { mode, name, oid };
    start = nul + 1 + hashBytes;
  }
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
  const { limits, rows } = walk;
  const tree = object(walk.objects, oid, "tree");
  for (const entry of rawTree(tree, walk.format, limits.maxPathBytes)) {
    if (rows.length >= limits.maxEntries) refuse("oversized");
    const row = entryRow(entry, prefix, walk);
    rows.push(row);
    if (walk.expanded > limits.maxExpandedBytes) refuse("oversized");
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

/** A trie node for each link and each directory above one; nodes elsewhere are never needed. */
interface LinkNode {
  readonly children: Map<string, LinkNode>;
  link?: string;
}

/** The directories walked so far; undefined marks one the tree does not hold a link below. */
type LinkStack = (LinkNode | undefined)[];

interface LinkWalk {
  readonly root: LinkNode;
  hops: number;
  /** Components visited and stack entries built across every link in the tree. */
  steps: number;
}

function step(walk: LinkWalk, count: number): void {
  walk.steps += count;
  if (walk.steps > MAX_LINK_STEPS) refuse("oversized");
}

function stepLink(stack: LinkStack, part: string, walk: LinkWalk): boolean {
  step(walk, 1);
  if (part === "" || part === ".") return true;
  if (part === "..") return stack.splice(-1, 1).length === 1;
  if (isProtectedComponent(part)) return false;
  const parent = stack.length === 0 ? walk.root : stack[stack.length - 1];
  const node = parent?.children.get(part);
  if (node?.link === undefined) {
    stack.push(node);
    return true;
  }
  walk.hops += 1;
  return walk.hops <= MAX_LINK_HOPS && resolveLink(stack, node.link, walk);
}

/**
 * Resolves `link`, read in the directory `stack` names, through the imported tree's own links
 * exactly as the kernel would, leaving the result in `stack`; false when it leaves the root,
 * crosses a protected component or does not settle. Each component costs constant work.
 */
function resolveLink(stack: LinkStack, link: string, walk: LinkWalk): boolean {
  if (link.startsWith("/")) return false;
  for (const part of link.split("/")) if (!stepLink(stack, part, walk)) return false;
  return true;
}

function linkNode(nodes: Map<string, LinkNode>, path: string): LinkNode {
  const found = nodes.get(path);
  if (found !== undefined) return found;
  const slash = path.lastIndexOf("/");
  const parent = linkNode(nodes, slash === -1 ? "" : path.slice(0, slash));
  const node: LinkNode = { children: new Map() };
  parent.children.set(path.slice(slash + 1), node);
  nodes.set(path, node);
  return node;
}

/** The stack of directories that hold the link at `path`. */
function linkDirectory(path: string, walk: LinkWalk): LinkStack {
  const stack: LinkStack = [];
  let node: LinkNode | undefined = walk.root;
  for (const part of path.split("/").slice(0, -1)) {
    node = node?.children.get(part);
    stack.push(node);
  }
  step(walk, stack.length + 1);
  return stack;
}

/** Refuses the tree when any link escapes the root or reaches a protected component. */
function checkLinks(links: ReadonlyMap<string, string>): void {
  const root: LinkNode = { children: new Map() };
  const nodes = new Map<string, LinkNode>([["", root]]);
  for (const [path, link] of links) linkNode(nodes, path).link = link;
  const walk: LinkWalk = { root, hops: 0, steps: 0 };
  for (const [path, link] of links) {
    walk.hops = 0;
    if (!resolveLink(linkDirectory(path, walk), link, walk)) refuse("unsafe-entry");
  }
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

/**
 * Joins validated rows with their blobs and refuses any link that escapes or reaches `.git`. An
 * expanded tree can be far larger than its bundle, so the content scan covers each blob once and
 * yields the event loop; `pacer` ends the work at a yield by throwing, with no entries returned.
 */
export async function importedEntries(
  rows: readonly GitTreeRow[],
  objects: ReadonlyMap<string, GitObject>,
  pacer: WorkPacer,
): Promise<ImportedEntry[]> {
  const entries: ImportedEntry[] = [];
  const clean = new Set<string>();
  const links = new Map<string, string>();
  for (const row of rows) {
    await pacer.spend(0);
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
    if (!clean.has(row.oid)) {
      if (!(await hasNoCredentialContentPaced(data, pacer.spend))) refuse("secret-content");
      clean.add(row.oid);
    }
    entries.push({ path: row.path, type: "file", mode: row.kind === "file" ? 0o644 : 0o755, data });
  }
  checkLinks(links);
  return entries;
}
