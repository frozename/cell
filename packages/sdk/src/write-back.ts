import { LeaseIdSchema, type SyncOutResponse, type WriteBackRefusal } from "@cell/contract";
import { posix } from "node:path";

import type { ClientFileSystem } from "./client-filesystem.js";

import { absolutePath } from "./client-state.js";
import { WriteBackBudget } from "./write-back-budget.js";
import { checkPackExpansion, completePack, wholeEntry } from "./write-back-pack.js";
import {
  checkContent,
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
};

export type WriteBackResult =
  | { readonly outcome: "applied"; readonly ref: string; readonly head: string }
  | { readonly outcome: "none" }
  /** The node refused the write-back. */
  | { readonly outcome: "refused"; readonly refused: readonly WriteBackRefusal[] }
  /** This client refused the node's reply. No ref was created. */
  | { readonly outcome: "rejected"; readonly reason: WriteBackRejectionReason };

type BundleReply = Extract<SyncOutResponse, { format: "git-bundle" }>;
type GitInput = Uint8Array<ArrayBuffer> | Blob;
type Git = (args: readonly string[], stdin?: GitInput) => Promise<GitReply>;
type GitReply = { readonly exit: number; readonly stdout: Uint8Array };
type ObjectInfo = {
  readonly oid: string;
  readonly type: "commit" | "tree" | "blob";
  readonly size: number;
};

const LF = 0x0a;
const MAX_HEADER_BYTES = 65_536;
/** Object bytes requested from one `cat-file`, so a large tree is never held in memory whole. */
const READ_BATCH_BYTES = 32 * 1024 * 1024;

const environment = {
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  // The policy walk must see the objects the ref will name, not a local substitute for them.
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
};

const configuration = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.commitGraph=false",
  "core.logAllRefUpdates=false",
].flatMap((setting) => ["-c", setting]);

function hardenedGit(git: string, root: string): Git {
  return async (args, stdin) => {
    const child = Bun.spawn({
      cmd: [
        git,
        "--git-dir",
        posix.join(root, ".git"),
        "--work-tree",
        root,
        ...configuration,
        ...args,
      ],
      cwd: root,
      env: { ...environment, GIT_CEILING_DIRECTORIES: root },
      stdin: stdin ?? "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [exit, stdout] = await Promise.all([
      child.exited,
      new Response(child.stdout).arrayBuffer(),
    ]);
    return { exit, stdout: new Uint8Array(stdout) };
  };
}

function text(reply: GitReply): string {
  return Buffer.from(reply.stdout).toString("utf8");
}

async function verified(git: Git, args: readonly string[], stdin?: GitInput): Promise<GitReply> {
  const reply = await git(args, stdin);
  if (reply.exit !== 0) reject("integrity");
  return reply;
}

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

function oidInput(oids: Iterable<string>): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode([...oids].map((oid) => oid + "\n").join(""));
}

function outputLines(reply: GitReply): string[] {
  return text(reply)
    .split("\n")
    .filter((line) => line !== "");
}

function objectInfo(line: string): ObjectInfo {
  const [oid = "", type, size] = line.split(" ");
  if (type !== "commit" && type !== "tree" && type !== "blob") return reject("integrity");
  return { oid, type, size: Number(size) };
}

/** The type and size Git recorded for each object. */
async function describeObjects(git: Git, oids: Iterable<string>): Promise<ObjectInfo[]> {
  const info = await verified(git, ["cat-file", "--buffer", "--batch-check"], oidInput(oids));
  return outputLines(info).map(objectInfo);
}

/** Every object the new commits' trees reach. */
async function reachable(
  git: Git,
  commits: readonly string[],
  budget: WriteBackBudget,
): Promise<ObjectInfo[]> {
  const listed = await verified(
    git,
    ["rev-list", "--objects", "--no-object-names", "--no-walk", "--stdin"],
    oidInput(commits),
  );
  const objects = await describeObjects(git, new Set(outputLines(listed)));
  for (const { size } of objects) budget.spend("objectBytes", size);
  return objects;
}

function batches(objects: readonly ObjectInfo[]): ObjectInfo[][] {
  const groups: ObjectInfo[][] = [];
  let bytes = Infinity;
  for (const object of objects) {
    bytes += object.size;
    if (bytes > READ_BATCH_BYTES) {
      groups.push([]);
      bytes = object.size;
    }
    groups.at(-1)?.push(object);
  }
  return groups;
}

async function readObjects(
  git: Git,
  objects: readonly ObjectInfo[],
  use: (object: ObjectInfo, data: Uint8Array) => void,
): Promise<void> {
  for (const batch of batches(objects)) {
    const { stdout } = await verified(
      git,
      ["cat-file", "--buffer", "--batch"],
      oidInput(batch.map(({ oid }) => oid)),
    );
    let start = 0;
    for (const object of batch) {
      const data = start + `${object.oid} ${object.type} ${String(object.size)}\n`.length;
      if (stdout[data - 1] !== LF || stdout[data + object.size] !== LF) reject("integrity");
      use(object, stdout.subarray(data, data + object.size));
      start = data + object.size + 1;
    }
  }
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
  const bases = await describeObjects(git, declared.keys());
  for (const { size } of bases) budget.spend("baseBytes", size);
  if (bases.some(({ oid, size }) => declared.get(oid) !== size)) reject("integrity");
  const entries: Uint8Array[] = [];
  await readObjects(git, bases, ({ type }, data) => {
    entries.push(wholeEntry(type, data));
  });
  return completePack(pack, entries, hashBytes);
}

/** Applies the write-back policy to the complete tree of every commit between base and head. */
async function checkCommits(git: Git, reply: BundleReply, budget: WriteBackBudget): Promise<void> {
  const commits = outputLines(await verified(git, ["rev-list", reply.head, "^" + reply.base]));
  // A tag object at head peels to a commit with another name, so it never appears here.
  if (!commits.includes(reply.head)) reject("bundle-ref");
  const objects = await reachable(git, commits, budget);
  const roots: string[] = [];
  const trees = new Map<string, Tree>();
  const linkBlobs = new Set<string>();
  await readObjects(
    git,
    objects.filter(({ type }) => type !== "blob"),
    ({ oid, type }, data) => {
      if (type === "commit") {
        checkContent(data);
        roots.push(commitTree(data));
        return;
      }
      const tree = parseTree(data, reply.head.length / 2);
      trees.set(oid, tree);
      for (const entry of tree.values()) if (entry.kind === "symlink") linkBlobs.add(entry.oid);
    },
  );
  const blobs = objects.filter(({ type }) => type === "blob");
  const links = new Map<string, string>();
  await readObjects(git, blobs, ({ oid }, data) => {
    checkContent(data);
    if (linkBlobs.has(oid)) links.set(oid, linkTarget(data));
  });
  const blobSizes = new Map(blobs.map(({ oid, size }) => [oid, size]));
  const policy = new TreePolicy({ trees, blobSizes, links }, budget);
  for (const root of roots) policy.check(root);
}

async function createRef(git: Git, ref: string, head: string): Promise<void> {
  // Some Git versions overwrite a symbolic ref to a missing branch in a create-only update.
  if ((await git(["symbolic-ref", "--quiet", ref])).exit === 0) reject("ref-exists");
  // An all-zero old value makes the update create-only, atomically with the ref's lock.
  const created = await git(["update-ref", "--no-deref", ref, head, "0".repeat(head.length)]);
  if (created.exit === 0) return;
  if ((await git(["rev-parse", "--verify", "--quiet", ref])).exit === 0) reject("ref-exists");
  throw new Error("Cannot create the write-back ref");
}

async function applyBundle(
  git: Git,
  fs: ClientFileSystem,
  reply: BundleReply,
  body: Uint8Array,
  ref: string,
  budget: WriteBackBudget,
): Promise<void> {
  const pack = bundlePack(body, reply, ref);
  const located = await git(["rev-parse", "--absolute-git-dir"]);
  if (located.exit !== 0) throw new TypeError("Cannot open the client repository");
  const gitDir = absolutePath(text(located).replace(/\n$/, ""));
  // The full name must come back: in a repository of a longer object format, a shorter name would
  // still resolve as a prefix, and the pack would then be read with the wrong name length.
  const base = await git(["rev-parse", "--verify", "--quiet", reply.base + "^{commit}"]);
  if (base.exit !== 0 || text(base) !== reply.base + "\n") reject("base-missing");
  const complete = await selfContainedPack(git, pack, reply.base.length / 2, budget);
  // index-pack writes objects and never a ref, and --strict runs fsck on each one it receives and
  // refuses duplicates. It rejects bytes after the pack only when its stdin is a regular file.
  await fs.withPrivateFile(gitDir, complete, async (path) => {
    await verified(git, ["index-pack", "--stdin", "--strict"], Bun.file(path));
  });
  const ancestor = await git(["merge-base", "--is-ancestor", reply.base, reply.head]);
  if (ancestor.exit !== 0) reject(ancestor.exit === 1 ? "not-descendant" : "integrity");
  await checkCommits(git, reply, budget);
  await createRef(git, ref, reply.head);
}

/** The write-back itself. Tests call it with lower limits and read the counted work. */
export async function runWriteBack(
  input: WriteBackInput,
  budget: WriteBackBudget,
): Promise<WriteBackResult> {
  const { response, body, fs } = input;
  const git = hardenedGit(absolutePath(input.git), absolutePath(input.root));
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
        await applyBundle(git, fs, response, body, ref, budget);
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
 * the filesystem capability itself fails.
 */
export async function applyWriteBack(input: WriteBackInput): Promise<WriteBackResult> {
  return await runWriteBack(input, new WriteBackBudget());
}
