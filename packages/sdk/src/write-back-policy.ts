import {
  hasNoCredentialContent,
  isDeniedFileBasename,
  MAX_TRANSFER_BYTES,
  workspacePath,
} from "@cell/contract";

export type WriteBackRejectionReason =
  | "body-length"
  | "unsupported-format"
  | "lease-id"
  | "bundle-header"
  | "bundle-prerequisite"
  | "bundle-ref"
  | "base-missing"
  | "not-descendant"
  | "integrity"
  | "oversized"
  | "denied-path"
  | "unsafe-entry"
  | "secret-content"
  | "ref-exists";

export class WriteBackRejection extends Error {
  readonly reason: WriteBackRejectionReason;

  constructor(reason: WriteBackRejectionReason) {
    super("Write-back rejected: " + reason);
    this.reason = reason;
  }
}

export function reject(reason: WriteBackRejectionReason): never {
  throw new WriteBackRejection(reason);
}

interface TreeEntry {
  readonly kind: "file" | "symlink" | "directory";
  readonly oid: string;
}

export type Tree = ReadonlyMap<string, TreeEntry>;

const MAX_PATH_BYTES = 4096;
const MAX_ENTRIES = 1_000_000;
const MAX_LINK_BYTES = 4096;
const MAX_LINK_HOPS = 40;
/** Link work for the whole bundle, so repeated subtrees cannot expand into unbounded walks. */
const MAX_LINK_STEPS = 4 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Raw tree modes exactly as Git writes them. Git canonicalises an unusual mode when it lists a
// tree, so the raw object is read instead. A gitlink (160000) is absent, hence refused.
const kinds: ReadonlyMap<string, TreeEntry["kind"]> = new Map([
  ["100644", "file"],
  ["100755", "file"],
  ["120000", "symlink"],
  ["40000", "directory"],
]);

// The code points HFS+ ignores in a name, which Git strips under core.protectHFS.
const hfsIgnorable = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/** The hashed NTFS short name of `.gitmodules`: up to six prefix characters, `~` and a number. */
function isHashedGitmodules(folded: string): boolean {
  const match = /^([^~]{0,6})~[1-9][0-9]*$/u.exec(folded);
  return folded.length === 8 && match !== null && "gi7eba".startsWith(match[1] ?? "~");
}

/**
 * One key for every spelling that a case-insensitive or normalising filesystem may treat as the same
 * name. The upper-case step applies the full case foldings that lower-casing alone misses, such as a
 * long s to `s` and a sharp s to `ss`. The key may join names that a filesystem keeps apart.
 */
function foldName(name: string): string {
  if (/^[\0-\x7f]*$/.test(name)) return name.toLowerCase();
  return name
    .replaceAll(hfsIgnorable, "")
    .normalize("NFD")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .normalize("NFD");
}

/** The folded name of the file NTFS would open: no stream suffix and no trailing dots or spaces. */
function ntfsName(name: string): string {
  return foldName(name)
    .replace(/:.*$/su, "")
    .replace(/[. ]+$/u, "");
}

/** Matches the case, Unicode, HFS+ and NTFS spellings that a checkout may resolve to a protected name. */
export function isProtectedName(name: string): boolean {
  const folded = ntfsName(name);
  return (
    [".git", "git~1", "node_modules", ".gitmodules"].includes(folded) ||
    /^gitmod~[1-4]$/u.test(folded) ||
    isHashedGitmodules(folded)
  );
}

/**
 * Applies the credential filename policy to every spelling of a file's name. The name with its colon
 * is checked too, because the colon is an ordinary character on other filesystems.
 */
function isCredentialName(name: string): boolean {
  return isDeniedFileBasename(foldName(name)) || isDeniedFileBasename(ntfsName(name));
}

function hasControl(text: string): boolean {
  return /\p{Cc}/u.test(text);
}

function decode(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    return reject("unsafe-entry");
  }
}

function treeEntry(mode: string, name: string, oid: string): TreeEntry {
  const kind = kinds.get(mode);
  if (
    kind === undefined ||
    name.includes("/") ||
    hasControl(name) ||
    !workspacePath.safeParse(name).success
  ) {
    reject("unsafe-entry");
  }
  if (isProtectedName(name) || (kind === "file" && isCredentialName(name))) {
    reject("denied-path");
  }
  return { kind, oid };
}

/** Parses one raw tree object and applies the policy that depends only on an entry's own name. */
export function parseTree(data: Uint8Array, hashBytes: number): Tree {
  const tree = new Map<string, TreeEntry>();
  let start = 0;
  while (start < data.byteLength) {
    const space = data.indexOf(0x20, start);
    const nul = data.indexOf(0, space + 1);
    const end = nul + 1 + hashBytes;
    if (space === -1 || nul === -1 || end > data.byteLength) reject("integrity");
    const name = decode(data.subarray(space + 1, nul));
    const oid = Buffer.from(data.subarray(nul + 1, end)).toString("hex");
    if (tree.has(name)) reject("integrity");
    tree.set(name, treeEntry(decode(data.subarray(start, space)), name, oid));
    start = end;
  }
  return tree;
}

export function commitTree(data: Uint8Array): string {
  const line = Buffer.from(data.subarray(0, 70)).toString("latin1");
  const oid = /^tree ([0-9a-f]{40}|[0-9a-f]{64})\n/.exec(line)?.[1];
  return oid ?? reject("integrity");
}

export function checkContent(data: Uint8Array): void {
  // As a string, a long label run would make the private-key pattern give up without a match.
  if (!hasNoCredentialContent(data)) reject("secret-content");
}

export function linkTarget(data: Uint8Array): string {
  if (data.byteLength === 0 || data.byteLength > MAX_LINK_BYTES) reject("unsafe-entry");
  const link = decode(data);
  if (hasControl(link) || link.includes("\\") || link.startsWith("/")) reject("unsafe-entry");
  return link;
}

/** What a tree expands to, computed once per tree object however often it is repeated. */
interface Extent {
  readonly entries: number;
  readonly bytes: number;
  readonly pathBytes: number;
  readonly links: boolean;
}

export interface WriteBackObjects {
  readonly trees: ReadonlyMap<string, Tree>;
  readonly blobSizes: ReadonlyMap<string, number>;
  readonly links: ReadonlyMap<string, string>;
}

/** The directories walked so far; undefined marks a name the tree does not hold as a directory. */
type Directories = (Tree | undefined)[];

/**
 * Maps each folded name of a tree to its one exact name. Two spellings of a name become one place in
 * a case-insensitive checkout, so a link's path is only known if neither is a directory or a link.
 */
function exactNames(tree: Tree): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const [name, { kind }] of tree) {
    const folded = foldName(name);
    const twin = names.get(folded);
    if (twin !== undefined && (kind !== "file" || tree.get(twin)?.kind !== "file")) {
      reject("unsafe-entry");
    }
    names.set(folded, name);
  }
  return names;
}

/** Applies the policy that depends on where an entry sits: expansion bounds and link targets. */
export class TreePolicy {
  private readonly objects: WriteBackObjects;
  private readonly checked = new Set<string>();
  private readonly extents = new Map<string, Extent>();
  private readonly names = new Map<Tree, ReadonlyMap<string, string>>();
  private readonly parts = new Map<string, string>();
  private steps = 0;
  private hops = 0;

  constructor(objects: WriteBackObjects) {
    this.objects = objects;
  }

  check(root: string): void {
    // Not `extents`: that also holds subtrees, whose links were checked only at a greater depth.
    if (this.checked.has(root)) return;
    this.checked.add(root);
    const { bytes, entries } = this.extent(root, 0);
    if (bytes > MAX_TRANSFER_BYTES || entries > MAX_ENTRIES) reject("oversized");
    this.checkLinks(root, []);
  }

  private tree(oid: string): Tree {
    return this.objects.trees.get(oid) ?? reject("integrity");
  }

  private extent(oid: string, depth: number): Extent {
    const known = this.extents.get(oid);
    if (known !== undefined) return known;
    // Every level adds at least a separator and one byte to the path.
    if (depth * 2 > MAX_PATH_BYTES) reject("unsafe-entry");
    const total = { entries: 0, bytes: 0, pathBytes: 0, links: false };
    for (const [name, entry] of this.tree(oid)) {
      const child = this.entryExtent(entry, depth);
      const nameBytes = Buffer.byteLength(name);
      total.entries += 1 + child.entries;
      total.bytes += child.bytes;
      total.pathBytes = Math.max(total.pathBytes, nameBytes + child.pathBytes);
      total.links ||= child.links;
    }
    // One more byte for the separator that joins this tree to its parent.
    total.pathBytes += 1;
    if (total.pathBytes > MAX_PATH_BYTES + 1) reject("unsafe-entry");
    this.extents.set(oid, total);
    return total;
  }

  private entryExtent(entry: TreeEntry, depth: number): Extent {
    if (entry.kind === "directory") return this.extent(entry.oid, depth + 1);
    const bytes = this.objects.blobSizes.get(entry.oid) ?? reject("integrity");
    return { entries: 0, bytes, pathBytes: 0, links: entry.kind === "symlink" };
  }

  private exactNames(tree: Tree): ReadonlyMap<string, string> {
    const names = this.names.get(tree) ?? exactNames(tree);
    this.names.set(tree, names);
    return names;
  }

  /** Folds each distinct link component once, since a repeated link repeats its components. */
  private foldPart(part: string): string {
    const known = this.parts.get(part);
    if (known !== undefined) return known;
    if (isProtectedName(part)) reject("unsafe-entry");
    const folded = foldName(part);
    this.parts.set(part, folded);
    return folded;
  }

  /** Finds a link component, refusing one that only a case-insensitive checkout would find. */
  private lookup(tree: Tree | undefined, part: string): TreeEntry | undefined {
    const folded = this.foldPart(part);
    if (tree === undefined) return undefined;
    const entry = tree.get(part);
    if (entry === undefined && this.exactNames(tree).has(folded)) reject("unsafe-entry");
    return entry;
  }

  private step(count: number): void {
    this.steps += count;
    if (this.steps > MAX_LINK_STEPS) reject("oversized");
  }

  private checkLinks(oid: string, above: Directories): void {
    if (this.extents.get(oid)?.links !== true) return;
    const tree = this.tree(oid);
    this.exactNames(tree);
    const directories = [...above, tree];
    this.step(tree.size + directories.length);
    for (const entry of tree.values()) {
      if (entry.kind === "directory") this.checkLinks(entry.oid, directories);
      if (entry.kind === "symlink") {
        this.step(directories.length);
        this.hops = 0;
        this.follow([...directories], entry.oid);
      }
    }
  }

  /** Resolves a link through the commit's own tree as the kernel would, never leaving the root. */
  private follow(directories: Directories, link: string): void {
    this.hops += 1;
    if (this.hops > MAX_LINK_HOPS) reject("unsafe-entry");
    const target = this.objects.links.get(link) ?? reject("integrity");
    for (const part of target.split("/")) this.enter(directories, part);
  }

  private enter(directories: Directories, part: string): void {
    this.step(1);
    if (part === "" || part === ".") return;
    if (part === "..") {
      directories.pop();
      if (directories.length === 0) reject("unsafe-entry");
      return;
    }
    const entry = this.lookup(directories.at(-1), part);
    if (entry?.kind === "symlink") {
      this.follow(directories, entry.oid);
      return;
    }
    directories.push(entry?.kind === "directory" ? this.tree(entry.oid) : undefined);
  }
}
