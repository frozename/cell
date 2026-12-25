import type { SyncOutResponse } from "@cell/contract";

import { SyncOutResponseSchema } from "@cell/contract";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { applyWriteBack, type WriteBackResult } from "../src/index.js";
import { fixtureFs } from "./concrete-fs.js";

export const LEASE = "lease-1";
export const REF = "refs/cell/out/" + LEASE;

export function gitBinary(): string {
  const git = Bun.which("git");
  if (git === null) throw new Error("Host git is required");
  return git;
}

export async function gitBytes(
  repo: string,
  args: readonly string[],
  stdin?: Uint8Array<ArrayBuffer>,
  env: Readonly<Record<string, string>> = {},
): Promise<Buffer> {
  const child = Bun.spawn({
    cmd: [gitBinary(), "-c", "user.name=cell", "-c", "user.email=cell@example.com", ...args],
    cwd: repo,
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      ...env,
    },
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
  ]);
  if (exit !== 0) throw new Error(`Fixture git ${args[0] ?? ""} failed: ${stderr}`);
  return Buffer.from(stdout);
}

export async function git(repo: string, ...args: string[]): Promise<string> {
  return (await gitBytes(repo, args)).toString("utf8").trim();
}

export type Fixture = {
  readonly client: string;
  /** A separate repository standing in for the lease, sharing only the client's history. */
  readonly lease: string;
  readonly base: string;
  /** The base's parent: a commit both repositories hold that is not the base. */
  readonly older: string;
};

export async function repositories(dir: string, format = "sha1"): Promise<Fixture> {
  const client = join(dir, "client");
  const lease = join(dir, "lease");
  await mkdir(client);
  await git(client, "init", "-q", "-b", "main", `--object-format=${format}`);
  await writeFile(join(client, "file"), "older\n");
  await git(client, "add", "file");
  await git(client, "commit", "-qm", "older");
  await writeFile(join(client, "file"), "base\n");
  await git(client, "commit", "-qam", "base");
  await git(dir, "clone", "-q", client, lease);
  const base = await git(client, "rev-parse", "HEAD");
  return { client, lease, base, older: await git(client, "rev-parse", "HEAD^") };
}

export type Entry = {
  readonly mode: string;
  readonly name: string | Uint8Array;
  readonly oid: string;
};

export async function blob(repo: string, content: string): Promise<string> {
  const args = ["hash-object", "-w", "--stdin"];
  return (await gitBytes(repo, args, new TextEncoder().encode(content))).toString().trim();
}

/** Writes a raw tree object, so it can hold names and modes that no Git index accepts. */
export async function rawTree(repo: string, entries: readonly Entry[]): Promise<string> {
  const bytes = Buffer.concat(
    entries.flatMap(({ mode, name, oid }) => [
      Buffer.from(mode + " "),
      Buffer.from(name),
      Buffer.from([0]),
      Buffer.from(oid, "hex"),
    ]),
  );
  const args = ["hash-object", "-t", "tree", "-w", "--literally", "--stdin"];
  return (await gitBytes(repo, args, new Uint8Array(bytes))).toString().trim();
}

export async function commit(repo: string, tree: string, ...parents: string[]): Promise<string> {
  const args = parents.flatMap((parent) => ["-p", parent]);
  return await git(repo, "commit-tree", tree, ...args, "-m", "work");
}

/** Commits a tree holding one file at `path`, whose components may be any bytes Git can store. */
export async function commitFile(
  { lease, base }: Fixture,
  path: readonly string[],
  content = "content\n",
  mode = "100644",
): Promise<string> {
  let entry = { mode, oid: await blob(lease, content) };
  for (const name of path.toReversed()) {
    entry = { mode: "40000", oid: await rawTree(lease, [{ ...entry, name }]) };
  }
  return await commit(lease, entry.oid, base);
}

export async function bundle(
  { lease, base }: Fixture,
  head: string,
  refs: readonly string[] = [REF],
): Promise<Uint8Array> {
  for (const ref of refs) await git(lease, "update-ref", ref, head);
  return await gitBytes(lease, ["bundle", "create", "-q", "-", ...refs, "^" + base]);
}

export function bundleReply(base: string, head: string, bytes: number): SyncOutResponse {
  return SyncOutResponseSchema.parse({ format: "git-bundle", base, head, bytes });
}

export async function apply(
  root: string,
  response: SyncOutResponse,
  body: Uint8Array,
  leaseId = LEASE,
): Promise<WriteBackResult> {
  return await applyWriteBack({ git: gitBinary(), root, leaseId, response, body, fs: fixtureFs });
}

/** Bundles `head` honestly, as a lease would, and applies it to the client. */
export async function writeBack(fixture: Fixture, head: string): Promise<WriteBackResult> {
  const body = await bundle(fixture, head);
  return await apply(fixture.client, bundleReply(fixture.base, head, body.byteLength), body);
}

async function digest(path: string, symlink: boolean): Promise<string> {
  if (symlink) return "link:" + (await readlink(path));
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

export async function objectFiles(client: string): Promise<string[]> {
  return (await readdir(join(client, ".git", "objects"), { recursive: true })).sort();
}

/** Every file of the client, work tree and Git directory alike, except the object store. */
export async function clientFiles(client: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const entries = await readdir(client, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    const name = path.slice(client.length + 1);
    if (entry.isDirectory() || name.startsWith(".git/objects/")) continue;
    files[name] = await digest(path, entry.isSymbolicLink());
  }
  return files;
}

export async function clientState(client: string): Promise<Record<string, string>> {
  return {
    refs: await git(client, "for-each-ref", "--format=%(refname) %(objectname)"),
    head: await git(client, "symbolic-ref", "HEAD"),
    commit: await git(client, "rev-parse", "HEAD"),
    index: await git(client, "ls-files", "--stage", "--debug"),
    status: await git(client, "status", "--porcelain=v2", "--branch", "--untracked-files=all"),
  };
}
