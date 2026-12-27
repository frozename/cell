import { AcquireRequestSchema } from "@cell/contract";
import { createHash } from "node:crypto";
import { posix } from "node:path";

import { withoutTrailing } from "./trailing-run.js";

export type RepoKeyExec = (
  args: readonly string[],
) => Promise<{ exitCode: number; stdout: string }>;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const DEFAULT_PORTS: Readonly<Record<string, number>> = {
  "git:": 9418,
  "http:": 80,
  "https:": 443,
  "ssh:": 22,
};

type RemoteParts = {
  readonly host: string;
  readonly port: string;
  readonly path: string;
};

function schemeRemote(url: string): RemoteParts | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol === "file:") return undefined;
  const fallback = DEFAULT_PORTS[parsed.protocol];
  const port = fallback !== undefined && Number(parsed.port) === fallback ? "" : parsed.port;
  return { host: parsed.hostname, port, path: parsed.pathname };
}

function scpRemote(url: string): RemoteParts | undefined {
  const colon = url.indexOf(":");
  if (colon <= 0) return undefined;
  const slash = url.indexOf("/");
  if (slash !== -1 && slash < colon) return undefined;
  const at = url.lastIndexOf("@", colon);
  const host = url.slice(at + 1, colon);
  let path = url.slice(colon + 1);
  if (path.startsWith("~/")) path = path.slice(2);
  if (host === "" || path === "") return undefined;
  return { host, port: "", path };
}

function cleanPath(path: string): string {
  const unrooted = path.startsWith("/") ? path.slice(1) : path;
  const noTrail = withoutTrailing(unrooted, "/");
  if (!noTrail.endsWith(".git")) return noTrail;
  return withoutTrailing(noTrail.slice(0, -".git".length), "/");
}

/** Lowercase host plus path of a git remote URL, or undefined when it names no network host. */
export function normalizeRemote(url: string): string | undefined {
  const parts = url.includes("://") ? schemeRemote(url) : scpRemote(url);
  if (parts === undefined) return undefined;
  const host = parts.host.toLowerCase();
  const path = cleanPath(parts.path);
  if (host === "" || path === "") return undefined;
  const authority = parts.port === "" ? host : `${host}:${parts.port}`;
  return `${authority}/${path}`;
}

/** Domain-separated sha256 repository key, or undefined when it cannot satisfy the contract. */
export function repoKeyFrom(remote: string, rootCommit: string): string | undefined {
  const digest = createHash("sha256")
    .update(`cell-repo-key-v1\0${remote}\0${rootCommit}`)
    .digest("hex");
  const key = `r1-${digest}`;
  return AcquireRequestSchema.shape.requirements.shape.repoKey.safeParse(key).success
    ? key
    : undefined;
}

async function remoteName(exec: RepoKeyExec): Promise<string | undefined> {
  const listed = await exec(["remote"]);
  if (listed.exitCode !== 0) return undefined;
  const names = listed.stdout
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (names.includes("origin")) return "origin";
  return names.length === 1 ? names[0] : undefined;
}

async function remoteUrl(exec: RepoKeyExec, name: string): Promise<string | undefined> {
  const reply = await exec(["config", "--get", `remote.${name}.url`]);
  if (reply.exitCode !== 0) return undefined;
  const url = reply.stdout.trim();
  return url === "" ? undefined : url;
}

async function isShallow(exec: RepoKeyExec): Promise<boolean | undefined> {
  const reply = await exec(["rev-parse", "--is-shallow-repository"]);
  if (reply.exitCode !== 0) return undefined;
  const answer = reply.stdout.trim();
  if (answer === "true") return true;
  if (answer === "false") return false;
  return undefined;
}

async function rootCommit(exec: RepoKeyExec): Promise<string | undefined> {
  const reply = await exec(["rev-list", "--max-parents=0", "HEAD"]);
  if (reply.exitCode !== 0) return undefined;
  const roots = reply.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (roots.length === 0) return undefined;
  return roots.reduce((lowest, root) => (root < lowest ? root : lowest));
}

async function derive(exec: RepoKeyExec): Promise<string | undefined> {
  const name = await remoteName(exec);
  if (name === undefined) return undefined;
  const url = await remoteUrl(exec, name);
  if (url === undefined) return undefined;
  const remote = normalizeRemote(url);
  if (remote === undefined) return undefined;
  if ((await isShallow(exec)) !== false) return undefined;
  const commit = await rootCommit(exec);
  if (commit === undefined) return undefined;
  return repoKeyFrom(remote, commit);
}

/**
 * Stable reuse key for an enrolled repository: sha256 over the domain-separated
 * normalized remote and root commit. Returns the explicit key untouched, and
 * undefined — never a throw — whenever Git cannot prove a unique, complete,
 * network-addressable repository.
 */
export async function deriveRepoKey(
  exec: RepoKeyExec,
  explicit?: string,
): Promise<string | undefined> {
  if (explicit !== undefined) return explicit;
  try {
    return await derive(exec);
  } catch {
    return undefined;
  }
}

/** Bind a hardened git runner to one worktree, mirroring the snapshot enumeration spawn. */
export function gitRepoKeyExec(git: string, root: string): RepoKeyExec {
  return async (args) => {
    const child = Bun.spawn({
      cmd: [
        git,
        "--git-dir",
        posix.join(root, ".git"),
        "--work-tree",
        root,
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      cwd: root,
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CEILING_DIRECTORIES: root,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [exitCode, buffer] = await Promise.all([
      child.exited,
      new Response(child.stdout).arrayBuffer(),
    ]);
    return { exitCode, stdout: utf8.decode(buffer) };
  };
}
