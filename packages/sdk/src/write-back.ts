import { LeaseIdSchema, type SyncOutResponse, type WriteBackRefusal } from "@cell/contract";
import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import type { ClientFileSystem } from "./client-filesystem.js";

import { absolutePath } from "./client-state.js";
import { WriteBackBudget } from "./write-back-budget.js";
import {
  describeObjects,
  eachLine,
  type Git,
  hardenedGit,
  type ObjectInfo,
  oidInput,
  readObjects,
  shortText,
  verified,
} from "./write-back-git.js";
import { checkPackChecksum, checkPackExpansion, PackCompletion } from "./write-back-pack.js";
import {
  checkContent,
  checkLinkSize,
  commitTree,
  linkTarget,
  parseTree,
  type Tree,
  TreePolicy,
} from "./write-back-policy.js";
import {
  reject,
  WriteBackRejection,
  type WriteBackRejectionReason,
} from "./write-back-rejection.js";

export type { WriteBackRejectionReason } from "./write-back-rejection.js";

export type WriteBackInput = {
  /** Absolute path of the Git binary. */
  readonly git: string;
  /** Absolute root of the client repository's work tree. */
  readonly root: string;
  readonly leaseId: string;
  /** The reply line, already parsed with `SyncOutResponseSchema`. */
  readonly response: SyncOutResponse;
  /** Every byte that followed the reply line. */
  readonly body: Uint8Array;
  /** Its `withPrivateFile` is called with the repository's absolute Git directory as the root. */
  readonly fs: ClientFileSystem;
  /** Stops the running Git command and makes the call throw the signal's reason, with no ref. */
  readonly signal?: AbortSignal;
};

export type WriteBackResult =
  | { readonly outcome: "applied"; readonly ref: string; readonly head: string }
  | { readonly outcome: "none" }
  /** The node refused the write-back. */
  | { readonly outcome: "refused"; readonly refused: readonly WriteBackRefusal[] }
  /** This client refused the node's reply. No ref was created. */
  | { readonly outcome: "rejected"; readonly reason: WriteBackRejectionReason };

type BundleReply = Extract<SyncOutResponse, { format: "git-bundle" }>;
const LF = 0x0a;
const MAX_HEADER_BYTES = 65_536;

/**
 * The only ref a bundle may advertise, and the only ref a write-back creates. The contract's lease
 * id grammar admits `/`, `..` and other characters that would leave or nest the namespace, so the
 * id must also be a single safe ref component.
 */
function quarantineRef(leaseId: string): string {
  if (
    !LeaseIdSchema.safeParse(leaseId).success ||
    !/^[\w.-]+$/.test(leaseId) ||
    /^\.|\.\.|\.$|\.lock$/i.test(leaseId)
  ) {
    reject("lease-id");
  }
  return "refs/cell/out/" + leaseId;
}

function headerLines(body: Uint8Array): { lines: string[]; end: number } {
  const lines: string[] = [];
  let start = 0;
  for (;;) {
    const newline = body.indexOf(LF, start);
    if (newline === -1 || newline >= MAX_HEADER_BYTES) reject("bundle-header");
    if (newline === start) return { lines, end: newline + 1 };
    // A prerequisite line may end in a commit subject of any encoding.
    lines.push(Buffer.from(body.subarray(start, newline)).toString("latin1"));
    start = newline + 1;
  }
}

/** Skips the signature and the one capability a bundle needs: a v3 object format. */
function referenceLines(lines: readonly string[], hexLength: number): readonly string[] {
  const [signature, format] = lines;
  if (signature === "# v2 git bundle" && hexLength === 40) return lines.slice(1);
  if (
    signature === "# v3 git bundle" &&
    format === `@object-format=${hexLength === 40 ? "sha1" : "sha256"}`
  ) {
    return lines.slice(2);
  }
  return reject("bundle-header");
}

/** Checks the header against the reply and returns the pack, before Git sees any byte of it. */
function bundlePack(body: Uint8Array, reply: BundleReply, ref: string): Uint8Array {
  const { lines, end } = headerLines(body);
  const rest = referenceLines(lines, reply.head.length);
  const prerequisites = rest.filter((line) => line.startsWith("-"));
  const [prerequisite = ""] = prerequisites;
  if (prerequisites.length !== 1 || prerequisite.split(" ", 1)[0] !== "-" + reply.base) {
    reject("bundle-prerequisite");
  }
  const refs = rest.filter((line) => !line.startsWith("-"));
  if (refs.length !== 1 || refs[0] !== `${reply.head} ${ref}`) reject("bundle-ref");
  return body.subarray(end);
}

/** Bounds the pack and adds the client's own objects that its deltas build on. */
async function selfContainedPack(
  git: Git,
  pack: Uint8Array,
  hashBytes: number,
  budget: WriteBackBudget,
): Promise<Uint8Array> {
  const declared = checkPackExpansion(pack, hashBytes, budget);
  if (declared.size === 0) return pack;
  // Git checks the checksum of a pack it is given, but this one is about to be replaced.
  checkPackChecksum(pack, hashBytes);
  const bases: ObjectInfo[] = [];
  await describeObjects(git, [...declared.keys()], (base) => {
    budget.spend("baseBytes", base.size);
    if (declared.get(base.oid) !== base.size) reject("integrity");
    bases.push(base);
  });
  const completion = new PackCompletion(pack, hashBytes, bases);
  await readObjects(git, bases, ({ type }, data) => {
    completion.append(type, data);
  });
  return completion.finish();
}

async function newCommits(
  git: Git,
  { base, head }: BundleReply,
  budget: WriteBackBudget,
): Promise<string[]> {
  const commits: string[] = [];
  await eachLine(git, ["rev-list", head, "^" + base], undefined, (oid) => {
    budget.spend("commits", 1);
    commits.push(oid);
  });
  // A tag object at head peels to a commit with another name, so it never appears here.
  if (!commits.includes(head)) reject("bundle-ref");
  return commits;
}

type Reachable = Record<ObjectInfo["type"], ObjectInfo[]>;

/** Every object the new commits' trees reach, counted before any of them is read. */
async function reachable(
  git: Git,
  commits: readonly string[],
  budget: WriteBackBudget,
): Promise<Reachable> {
  const oids: string[] = [];
  const list = ["rev-list", "--objects", "--no-object-names", "--no-walk", "--stdin"];
  await eachLine(git, list, oidInput(commits), (oid) => {
    budget.spend("objects", 1);
    oids.push(oid);
  });
  const objects: Reachable = { commit: [], tree: [], blob: [] };
  await describeObjects(git, oids, (object) => {
    budget.spend("objectBytes", object.size);
    if (object.type === "tree") budget.spend("treeBytes", object.size);
    objects[object.type].push(object);
  });
  return objects;
}

/** Reads the targets of the given links, once their total size is known to be allowed. */
async function linkTargets(
  git: Git,
  links: readonly ObjectInfo[],
  budget: WriteBackBudget,
): Promise<ReadonlyMap<string, string>> {
  for (const { size } of links) {
    checkLinkSize(size);
    budget.spend("linkBytes", size);
  }
  const targets = new KeyedMap<string, string>();
  await readObjects(git, links, ({ oid }, data) => {
    targets.set(oid, linkTarget(data));
  });
  return targets;
}

/** Applies the write-back policy to the complete tree of every commit between base and head. */
async function checkCommits(git: Git, reply: BundleReply, budget: WriteBackBudget): Promise<void> {
  const objects = await reachable(git, await newCommits(git, reply, budget), budget);
  const roots = new KeyedSet<string>();
  await readObjects(git, objects.commit, (_, data) => {
    checkContent(data);
    roots.add(commitTree(data));
  });
  // Before the trees are parsed: the largest read buffer and the parsed entries never coexist.
  await readObjects(git, objects.blob, (_, data) => {
    checkContent(data);
  });
  const trees = new KeyedMap<string, Tree>();
  const linkOids = new KeyedSet<string>();
  await readObjects(git, objects.tree, ({ oid }, data) => {
    const tree = parseTree(data, reply.head.length / 2, budget);
    trees.set(oid, tree);
    for (const entry of tree.values()) if (entry.kind === "symlink") linkOids.add(entry.oid);
  });
  const linkBlobs = objects.blob.filter(({ oid }) => linkOids.has(oid));
  const links = await linkTargets(git, linkBlobs, budget);
  const blobSizes = new KeyedMap(objects.blob.map(({ oid, size }) => [oid, size] as const));
  const policy = new TreePolicy({ trees, blobSizes, links }, budget);
  for (const root of roots) policy.check(root);
}

async function createRef(git: Git, ref: string, head: string): Promise<void> {
  // Some Git versions overwrite a symbolic ref to a missing branch in a create-only update.
  if ((await git(["symbolic-ref", "--quiet", ref])) === 0) reject("ref-exists");
  // An all-zero old value makes the update create-only, atomically with the ref's lock.
  const created = await git(["update-ref", "--no-deref", ref, head, "0".repeat(head.length)]);
  if (created === 0) return;
  if ((await git(["rev-parse", "--verify", "--quiet", ref])) === 0) reject("ref-exists");
  throw new Error("Cannot create the write-back ref");
}

/** Stores the objects of a checked pack. Its completed copy is released before they are read. */
async function importPack(
  git: Git,
  fs: ClientFileSystem,
  gitDir: string,
  pack: Uint8Array,
  hashBytes: number,
  budget: WriteBackBudget,
): Promise<void> {
  const complete = await selfContainedPack(git, pack, hashBytes, budget);
  // index-pack writes objects and never a ref, and --strict runs fsck on each one it receives and
  // refuses duplicates. It rejects bytes after the pack only when its stdin is a regular file.
  await fs.withPrivateFile(gitDir, complete, async (path) => {
    await verified(git, ["index-pack", "--stdin", "--strict"], undefined, Bun.file(path));
  });
}

async function importBundle(
  git: Git,
  { fs, body }: WriteBackInput,
  reply: BundleReply,
  ref: string,
  budget: WriteBackBudget,
): Promise<void> {
  const pack = bundlePack(body, reply, ref);
  const located = await shortText(git, ["rev-parse", "--absolute-git-dir"]);
  if (located.exit !== 0) throw new TypeError("Cannot open the client repository");
  const gitDir = absolutePath(located.text.replace(/\n$/, ""));
  // The full name must come back: in a repository of a longer object format, a shorter name would
  // still resolve as a prefix, and the pack would then be read with the wrong name length.
  const base = await shortText(git, ["rev-parse", "--verify", "--quiet", reply.base + "^{commit}"]);
  if (base.exit !== 0 || base.text !== reply.base + "\n") reject("base-missing");
  await importPack(git, fs, gitDir, pack, reply.base.length / 2, budget);
  const ancestor = await git(["merge-base", "--is-ancestor", reply.base, reply.head]);
  if (ancestor !== 0) reject(ancestor === 1 ? "not-descendant" : "integrity");
  await checkCommits(git, reply, budget);
}

async function applyBundle(
  input: WriteBackInput,
  reply: BundleReply,
  ref: string,
  budget: WriteBackBudget,
): Promise<void> {
  const git = absolutePath(input.git);
  const root = absolutePath(input.root);
  await importBundle(hardenedGit(git, root, input.signal), input, reply, ref, budget);
  input.signal?.throwIfAborted();
  // Without the signal: stopping Git here could leave the ref created by a call that then throws.
  await createRef(hardenedGit(git, root), ref, reply.head);
}

/** The write-back itself. Tests call it with lower limits and read the counted work. */
export async function runWriteBack(
  input: WriteBackInput,
  budget: WriteBackBudget,
): Promise<WriteBackResult> {
  const { response, body } = input;
  try {
    if (body.byteLength !== response.bytes) reject("body-length");
    switch (response.format) {
      case "none":
        return { outcome: "none" };
      case "refused":
        return { outcome: "refused", refused: response.refused };
      case "git-patch":
        return reject("unsupported-format");
      case "git-bundle": {
        const ref = quarantineRef(input.leaseId);
        await applyBundle(input, response, ref, budget);
        return { outcome: "applied", ref, head: response.head };
      }
    }
  } catch (error) {
    if (error instanceof WriteBackRejection) return { outcome: "rejected", reason: error.reason };
    throw error;
  }
}

/**
 * Brings a complete `sync-out` reply into a client repository without touching HEAD, any branch or
 * tag, the index or the work tree. A `git-bundle` whose every new commit passes the write-back
 * policy ends as one new ref, `refs/cell/out/<lease>`; nothing is checked out or merged. Objects of
 * a rejected bundle, or the temporary pack of a failed import, may stay in the object store,
 * unreferenced, until Git prunes them.
 *
 * An untrustworthy reply resolves to `rejected`. The call throws only when the repository, Git or
 * the filesystem capability itself fails, or when `signal` aborts it.
 */
export async function applyWriteBack(input: WriteBackInput): Promise<WriteBackResult> {
  return await runWriteBack(input, new WriteBackBudget());
}
