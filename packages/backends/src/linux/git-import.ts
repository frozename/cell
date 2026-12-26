import { WorkPacer } from "@cell/executor";
import { isAbsolute } from "node:path";

import type { GitImportPodman } from "./git-import-container.js";
import type { CommandResult } from "./process.js";

import {
  DEFAULT_GIT_IMPORT_LIMITS,
  type GitImportLimits,
  GitImportRefusal,
  type GitImportRefusalReason,
  type ParsedGitBundle,
  parseGitBundle,
} from "./git-bundle.js";
import { GitImportContainer } from "./git-import-container.js";
import { importedEntries, type ImportedEntry, parseObjectBatch, treeRows } from "./git-tree.js";
import {
  cgroupParentArgs,
  engineArgs,
  NO_CONTAINER_LOG,
  seccompArgs,
  type UnitEngine,
  type UnitEngineOptions,
} from "./podman-dialect.js";
import { isDigestImage } from "./validation.js";

export type GitImportResult =
  | { readonly ok: true; readonly head: string; readonly entries: readonly ImportedEntry[] }
  | { readonly ok: false; readonly reason: GitImportRefusalReason | "unavailable" };

export interface GitImportResources {
  readonly memGiB: number;
  readonly cpuPct: number;
  readonly pids: number;
}

export interface GitImporterOptions extends GitImportPodman {
  /** A digest-pinned image with `/bin/sh` and `git` on `/usr/bin`. */
  readonly image: string;
  readonly limits?: Partial<GitImportLimits> | undefined;
  readonly resources?: GitImportResources;
  readonly timeoutMs?: number;
  /** The engine options the backend creates its units with; none leaves the host's defaults. */
  readonly engine?: UnitEngine | undefined;
  /** The systemd slice the backend creates its units under; none leaves Podman's own choice. */
  readonly cgroupParent?: string | undefined;
  /**
   * Receives a container that an ended import could not prove removed, before that import
   * reports its result. The receiver owns removing it.
   */
  readonly onUnproven?: (container: GitImportContainer) => void;
}

const DEFAULT_RESOURCES: GitImportResources = Object.freeze({ memGiB: 2, cpuPct: 100, pids: 64 });
const DEFAULT_TIMEOUT_MS = 120_000;
const LISTING_SLACK_BYTES = 16 * 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
/** Memory Git itself needs beside the tmpfs, whose pages count against the same memory cgroup. */
const GIT_HEADROOM_BYTES = 512 * 1024 * 1024;
/** The exit Podman reports when the kernel SIGKILLs the container, as the cgroup OOM killer does. */
const KILLED_EXIT = 137;

function scratchBytes(packBytes: number): number {
  return 2 * packBytes + LISTING_SLACK_BYTES;
}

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
  // POSIX sh has no portable pipefail, so a rev-list failure leaves a marker the last line checks.
  '{ git --git-dir=repo rev-list --objects --no-object-names "$1" || : >rev-list.failed; } | git --git-dir=repo cat-file --batch',
  "[ ! -e rev-list.failed ]",
].join("\n");

export function gitImportArgv(args: {
  readonly name: string;
  readonly image: string;
  readonly bundle: Pick<ParsedGitBundle, "format" | "head" | "pack">;
  readonly resources: GitImportResources;
  readonly engine?: UnitEngineOptions | undefined;
  readonly cgroupParent?: string | undefined;
}): string[] {
  const { pack, format, head } = args.bundle;
  const scratch = scratchBytes(pack.byteLength);
  return [
    ...engineArgs(args.engine ?? {}),
    "run",
    "--rm",
    "--interactive",
    "--name",
    args.name,
    "--network=none",
    "--pull=never",
    "--image-volume=ignore",
    NO_CONTAINER_LOG,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    ...seccompArgs(args.engine?.seccompProfile),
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
    ...cgroupParentArgs(args.cgroupParent),
    // Podman 4.9.3 checks --tmpfs options against an allowlist with no nr_inodes=, and an option
    // outside it fails the run with exit 125 before the container starts. The inode count stays
    // bounded without it: the script writes a fixed handful of files whatever the bundle holds
    // (index-pack --stdin writes one pack and its index), and tmpfs inodes are kernel memory
    // charged to the container's memory cgroup.
    "--tmpfs",
    `/import:rw,nosuid,nodev,noexec,mode=1777,size=${String(scratch)}`,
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

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Ends the host's work on an import whose caller has gone; nothing of it is returned. */
class ImportStopped extends Error {}

async function settle(
  result: CommandResult,
  bundle: ParsedGitBundle,
  limits: GitImportLimits,
  signal: AbortSignal | undefined,
): Promise<ImportedEntry[]> {
  if (result.timedOut) throw new GitImportRefusal("resource-limit");
  if (result.outputLimitReached) throw new GitImportRefusal("oversized");
  if (result.code === KILLED_EXIT) throw new GitImportRefusal("resource-limit");
  if (result.code !== 0) throw new GitImportRefusal("integrity");
  const stop = (): void => {
    if (signal?.aborted === true) throw new ImportStopped();
  };
  const pacer = new WorkPacer(stop);
  const objects = await parseObjectBatch(result.stdout, bundle.format, pacer);
  const rows = await treeRows(objects, bundle.head, bundle.format, limits, pacer);
  const entries = await importedEntries(rows, objects, pacer);
  stop();
  return entries;
}

/**
 * Imports an untrusted `git-in` bundle in a short-lived, networkless, read-only container and
 * returns the head commit's checkout as entries, without ever materialising a work tree. Every
 * bundle, object and entry that fails policy is refused; the importer fails closed.
 *
 * Host memory: an import holds the bundle body (at most `maxBundleBytes`) and the container's
 * object output (at most `maxExpandedBytes` plus 16 MiB) at once, outside any cgroup. The output
 * is collected into one buffer as it arrives, and parsed objects and returned entries share that
 * buffer rather than copy it. A caller that runs imports concurrently bounds their number by that
 * sum.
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
    if (!isAbsolute(options.podman[0] ?? "")) throw new Error("Podman path must be absolute");
    if (!isDigestImage(options.image)) throw new Error("Git import image must be digest-pinned");
    const { limits, resources } = this;
    const bounds = [
      limits.maxBundleBytes,
      limits.maxHeaderBytes,
      limits.maxObjects,
      limits.maxEntries,
      limits.maxBlobBytes,
      limits.maxExpandedBytes,
      limits.maxPathBytes,
      limits.maxTotalPathBytes,
      resources.memGiB,
      resources.cpuPct,
      resources.pids,
      this.timeoutMs,
    ];
    if (!bounds.every(positive)) throw new Error("Git import bounds must be positive integers");
    if (scratchBytes(limits.maxBundleBytes) + GIT_HEADROOM_BYTES > resources.memGiB * GIB)
      throw new Error("Git import memory must hold the scratch space of the largest bundle");
  }

  /** `signal` ends the import early, for example when its lease ends: it then reports `unavailable`. */
  async import(head: string, body: Uint8Array, signal?: AbortSignal): Promise<GitImportResult> {
    if (signal?.aborted === true) return { ok: false, reason: "unavailable" };
    let bundle: ParsedGitBundle;
    try {
      bundle = parseGitBundle(body, head, this.limits);
    } catch (error) {
      if (error instanceof GitImportRefusal) return { ok: false, reason: error.reason };
      throw error;
    }
    const result = await this.run(bundle, signal);
    if (result === "unavailable") return { ok: false, reason: "unavailable" };
    // Podman reserves 125-127 for its own failures; any other exit is the script's refusal.
    if (result.code >= 125 && result.code <= 127 && !result.timedOut)
      return { ok: false, reason: "unavailable" };
    try {
      const entries = await settle(result, bundle, this.limits, signal);
      return { ok: true, head: bundle.head, entries };
    } catch (error) {
      if (error instanceof ImportStopped) return { ok: false, reason: "unavailable" };
      if (error instanceof GitImportRefusal) return { ok: false, reason: error.reason };
      throw error;
    }
  }

  /** Runs the import container; one that may outlive its client is removed. */
  private async run(
    bundle: ParsedGitBundle,
    signal: AbortSignal | undefined,
  ): Promise<CommandResult | "unavailable"> {
    const { cgroupParent, engine, image } = this.options;
    // Before the container: an import the engine options do not allow yet runs nothing. It then
    // reports only "unavailable", so the reason is logged here.
    try {
      await engine?.prepare();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "its engine options are not ready";
      console.error(`git import container not created: ${reason}`);
      return "unavailable";
    }
    const container = GitImportContainer.create(this.options);
    let result: CommandResult;
    try {
      result = await container.run({
        argv: [
          ...this.options.podman,
          ...gitImportArgv({
            name: container.name,
            image,
            bundle,
            resources: this.resources,
            engine: engine?.options,
            cgroupParent,
          }),
        ],
        stdin: bundle.pack,
        env: this.options.podmanEnv,
        timeoutMs: this.timeoutMs,
        outputMaxBytes: this.limits.maxExpandedBytes + LISTING_SLACK_BYTES,
        // A client that ignores its stop could still create the container after its removal.
        escalateKill: true,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch {
      await this.clear(container);
      return "unavailable";
    }
    const stopped = signal?.aborted === true;
    // Only a client that ran to the end removed the container itself. One that stopped reading or
    // waiting, was stopped or failed may have left it running.
    if (result.code === 0 && !result.outputLimitReached && !stopped) container.gone();
    else await this.clear(container);
    return stopped ? "unavailable" : result;
  }

  private async clear(container: GitImportContainer): Promise<void> {
    if (!container.started) container.gone();
    else if (!(await container.remove())) this.options.onUnproven?.(container);
  }
}
