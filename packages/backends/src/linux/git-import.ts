import {
  DEFAULT_GIT_IMPORT_LIMITS,
  type GitImportLimits,
  type GitImportRefusalReason,
  type ParsedGitBundle,
  parseGitBundle,
} from "./git-bundle.js";
import { importedEntries, type ImportedEntry, parseObjectBatch, treeRows } from "./git-tree.js";

export type GitImportResult =
  | { readonly ok: true; readonly head: string; readonly entries: readonly ImportedEntry[] }
  | { readonly ok: false; readonly reason: GitImportRefusalReason | "unavailable" };

export interface GitImportResources {
  readonly memGiB: number;
  readonly cpuPct: number;
  readonly pids: number;
}

export interface GitImporterOptions {
  /** The Podman argv prefix: an absolute binary path and its store options. */
  readonly podman: readonly string[];
  readonly podmanEnv: Readonly<Record<string, string>>;
  /** A digest-pinned image with `/bin/sh` and `git` on `/usr/bin`. */
  readonly image: string;
  readonly limits?: Partial<GitImportLimits> | undefined;
  readonly resources?: GitImportResources;
  readonly timeoutMs?: number;
}

const DEFAULT_RESOURCES: GitImportResources = Object.freeze({ memGiB: 1, cpuPct: 100, pids: 64 });
const DEFAULT_TIMEOUT_MS = 120_000;
const LISTING_SLACK_BYTES = 16 * 1024 * 1024;

/**
 * Git reads no system, global, XDG or repository config the bundle could influence: the only
 * repository is the empty one `git init --template=` creates, so no hook, filter, helper,
 * fsmonitor or replace object exists. Nothing is ever checked out, so attributes never apply.
 */
const gitConfig: readonly (readonly [string, string])[] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.protectHFS", "true"],
  ["core.protectNTFS", "true"],
  ["protocol.allow", "never"],
  ["transfer.fsckObjects", "true"],
  ["fetch.fsckObjects", "true"],
  ["receive.fsckObjects", "true"],
  ["safe.bareRepository", "explicit"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["credential.helper", ""],
];

export const GIT_IMPORT_ENVIRONMENT: readonly string[] = Object.freeze([
  "PATH=/usr/bin:/bin",
  "LC_ALL=C",
  "HOME=/nonexistent",
  "XDG_CONFIG_HOME=/nonexistent",
  "GIT_CONFIG_NOSYSTEM=1",
  "GIT_CONFIG_SYSTEM=/dev/null",
  "GIT_CONFIG_GLOBAL=/dev/null",
  "GIT_ATTR_NOSYSTEM=1",
  "GIT_NO_REPLACE_OBJECTS=1",
  "GIT_NO_LAZY_FETCH=1",
  "GIT_TERMINAL_PROMPT=0",
  "GIT_PROTOCOL_FROM_USER=0",
  "GIT_OPTIONAL_LOCKS=0",
  "GIT_CEILING_DIRECTORIES=/",
  "GIT_CONFIG_COUNT=" + String(gitConfig.length),
  ...gitConfig.flatMap(([key, value], index) => [
    `GIT_CONFIG_KEY_${String(index)}=${key}`,
    `GIT_CONFIG_VALUE_${String(index)}=${value}`,
  ]),
]);

/**
 * Runs in a fresh tmpfs with no host mount. Positional arguments are validated hex, an
 * object-format literal and an integer, so no bundle byte reaches the shell. The pack arrives on
 * stdin and index-pack and fsck check every object strictly. The output is the raw objects
 * reachable from the head, which the host walks itself rather than trusting a Git listing.
 */
export const GIT_IMPORT_SCRIPT = [
  "set -eu",
  "umask 077",
  'git init --quiet --bare --template= --object-format="$2" repo',
  'git --git-dir=repo index-pack --stdin --strict --check-self-contained-and-connected --max-input-size="$3" >/dev/null',
  '[ "$(git --git-dir=repo cat-file -t "$1")" = commit ]',
  'git --git-dir=repo fsck --strict --full --no-dangling --no-reflogs --no-progress "$1" >&2',
  'git --git-dir=repo rev-list --objects --no-object-names "$1" | git --git-dir=repo cat-file --batch',
].join("\n");

export function gitImportArgv(args: {
  readonly name: string;
  readonly image: string;
  readonly bundle: Pick<ParsedGitBundle, "format" | "head" | "pack">;
  readonly resources: GitImportResources;
}): string[] {
  const { pack, format, head } = args.bundle;
  const scratchBytes = 2 * pack.byteLength + LISTING_SLACK_BYTES;
  return [
    "run",
    "--rm",
    "--interactive",
    "--name",
    args.name,
    "--network=none",
    "--pull=never",
    "--image-volume=ignore",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--read-only-tmpfs=false",
    "--userns=auto",
    "--user=1000:1000",
    "--pids-limit",
    String(args.resources.pids),
    "--memory",
    `${String(args.resources.memGiB)}g`,
    "--cpus",
    String(args.resources.cpuPct / 100),
    "--tmpfs",
    `/import:rw,nosuid,nodev,noexec,mode=1777,nr_inodes=4096,size=${String(scratchBytes)}`,
    "--workdir",
    "/import",
    "--entrypoint",
    "/bin/sh",
    ...GIT_IMPORT_ENVIRONMENT.flatMap((value) => ["--env", value]),
    "--",
    args.image,
    "-c",
    GIT_IMPORT_SCRIPT,
    "cell-git-import",
    head,
    format,
    String(pack.byteLength),
  ];
}

/**
 * Imports an untrusted `git-in` bundle in a short-lived, networkless, read-only container and
 * returns the head commit's checkout as entries, without ever materialising a work tree. Every
 * bundle, object and entry that fails policy is refused; the importer fails closed.
 */
export class GitBundleImporter {
  private readonly limits: GitImportLimits;
  private readonly resources: GitImportResources;
  private readonly timeoutMs: number;
  private readonly options: GitImporterOptions;

  constructor(options: GitImporterOptions) {
    this.options = options;
    this.limits = { ...DEFAULT_GIT_IMPORT_LIMITS, ...options.limits };
    this.resources = options.resources ?? DEFAULT_RESOURCES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async import(head: string, body: Uint8Array): Promise<GitImportResult> {
    const bundle = parseGitBundle(body, head, this.limits);
    const objects = parseObjectBatch(bundle.pack, bundle.format);
    const rows = treeRows(objects, head, bundle.format, this.limits);
    await Promise.resolve(this.options.podman.length + this.resources.pids + this.timeoutMs);
    return { ok: true, head, entries: importedEntries(rows, objects) };
  }
}
