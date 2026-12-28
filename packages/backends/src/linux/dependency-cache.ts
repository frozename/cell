import type {
  CacheTuple,
  DependencyViews,
  EntryCheck,
  FillOutcome,
  ValidatedInputs,
} from "@cell/executor";

import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { type BigIntStats, constants, type Dirent, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve } from "node:path";

import type { DependencyCaps, LinuxBackendOptions } from "./types.js";

import { BackendConfigError } from "./backend-config-error.js";
import {
  decodeTreeUsage,
  namespaceCapped,
  NamespaceLocks,
  type TreeLimits,
  treeLimits,
  type TreeUsage,
} from "./dependency-caps.js";
import {
  type DependencyHelperCommands,
  type DependencyHelperResult,
  runDependencyHelper,
} from "./dependency-helper-process.js";
import { dependencyExit } from "./dependency-helper.js";
import { missing, patchPath, readChunks, record } from "./dependency-inputs.js";
import { ManifestUsageReader, usageFile } from "./dependency-manifest.js";
import { dependencyMemberPath } from "./paths.js";
import { confinedPath, realPath, safeVolumeSource, text } from "./validation.js";

/** Above the longest record of two safe integers. */
const usageRecordCap = 128;

type CacheAddress = Pick<CacheTuple, "namespace" | "cacheKey">;

function overlap(left: string, right: string): boolean {
  return resolve(left) === resolve(right) || confinedPath(left, right) || confinedPath(right, left);
}

export function configuredCacheRoot(root: string, options: LinuxBackendOptions): string {
  const cache = options.dependencyCacheRoot ?? join(root, "dependency-cache");
  if (
    !confinedPath(cache, root) ||
    !safeVolumeSource(cache) ||
    overlap(cache, options.workspaceRoot) ||
    overlap(cache, options.dependencyRoot)
  )
    throw new BackendConfigError(
      "INVALID_OPTION",
      "Dependency cache root must be confined and separate from workspace and dependency roots",
    );
  return cache;
}

function checkedAddress({ namespace, cacheKey }: CacheAddress): [string, string] {
  if (!/^[a-f0-9]{64}$/u.test(namespace) || !/^[a-f0-9]{64}$/u.test(cacheKey))
    throw new Error("Invalid dependency cache address");
  return [namespace, cacheKey];
}

function fileMode(mode: number): number {
  return mode & 0o7777;
}

// These paths are node-owned. Each parent is checked before a child is
// accessed, and opening the manifest also refuses a symlink at the leaf.
export function confinedIO<T, Args extends unknown[]>(
  root: string,
  path: string,
  operation: (path: string, ...args: Args) => T,
  ...args: Args
): T {
  if (!confinedPath(path, root)) throw new Error("Invalid dependency cache path");
  return operation(path, ...args);
}

function inspect(root: string, path: string): Promise<Stats> {
  return confinedIO<Promise<Stats>, [{ bigint: false }]>(root, path, lstat, { bigint: false });
}

class UnsafeCacheDirectory extends Error {}

async function assertDirectoryChain(path: string): Promise<void> {
  const root = parse(path).root;
  let current = root;
  for (const part of relative(root, path).split("/")) {
    current = join(current, part);
    if (!(await inspect(root, current)).isDirectory())
      throw new UnsafeCacheDirectory("Dependency staging parent is not a real directory");
  }
}

async function privateDirectory(
  root: string,
  path: string,
  serviceUid: number,
  exactMode = true,
): Promise<number> {
  try {
    await confinedIO(root, path, mkdir, { mode: 0o700, recursive: false });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const info = await inspect(root, path);
  if (
    !info.isDirectory() ||
    info.uid !== serviceUid ||
    (exactMode ? fileMode(info.mode) !== 0o700 : (info.mode & 0o022) !== 0)
  )
    throw new UnsafeCacheDirectory("Dependency cache directory is not private");
  return info.dev;
}

export interface Layout {
  readonly root: string;
  readonly entries: string;
  readonly staging: string;
  readonly trash: string;
}

export class DependencyCache {
  private readonly verified = new Set<string>();
  /** Staging directories of fills this process has not finished with. */
  private readonly live = new Set<string>();
  /** The staging directories a helper whose end was not proven may still use. */
  private readonly kept = new Set<string>();
  /** The entry each running publish is for, by its staging directory. */
  private readonly publishing = new Map<string, string>();
  /**
   * Entries whose state is not known: a helper that changes them may still run, or left a tree
   * that could not be withdrawn. Only a restart of the process puts them back in use.
   */
  private readonly outOfUse = new Set<string>();
  private ready?: Promise<Layout>;
  private readonly namespaces = new NamespaceLocks();

  private readonly root: string;
  private readonly cacheRoot: string;
  private readonly serviceUid: number;
  private readonly commands: DependencyHelperCommands;
  private readonly caps: DependencyCaps;

  constructor(
    root: string,
    cacheRoot: string,
    serviceUid: number,
    commands: DependencyHelperCommands,
    caps: DependencyCaps = {},
  ) {
    this.root = root;
    this.cacheRoot = cacheRoot;
    this.serviceUid = serviceUid;
    this.commands = commands;
    this.caps = caps;
  }

  private layout(): Promise<Layout> {
    this.ready ??= this.createLayout().catch((error: unknown) => {
      delete this.ready;
      throw error;
    });
    return this.ready;
  }

  private async createLayout(): Promise<Layout> {
    const root = await realPath(this.root);
    let cache = root;
    for (const part of relative(this.root, this.cacheRoot).split("/")) {
      cache = join(cache, part);
      await privateDirectory(
        root,
        cache,
        this.serviceUid,
        cache === join(root, relative(this.root, this.cacheRoot)),
      );
    }
    const entries = join(cache, "entries");
    const staging = join(cache, "staging");
    const trash = join(cache, "trash");
    const devices = await Promise.all(
      [entries, staging, trash].map(
        async (path) => await privateDirectory(root, path, this.serviceUid),
      ),
    );
    if (new Set(devices).size !== 1)
      throw new Error("Dependency cache directories are on different devices");
    return { root, entries, staging, trash };
  }

  private async entry(t: CacheAddress): Promise<string> {
    return join((await this.layout()).entries, ...checkedAddress(t));
  }

  locations(): Promise<Layout> {
    return this.layout();
  }

  entryPath(t: CacheAddress): Promise<string> {
    return this.entry(t);
  }

  isLive(staging: string): boolean {
    return this.live.has(staging);
  }

  /** False while a publish of the entry runs, or once the entry is out of use. */
  isSettled(entry: string): boolean {
    return !this.outOfUse.has(entry) && !new Set(this.publishing.values()).has(entry);
  }

  /** Refuses an entry whose helper may still run. Every other entry stays available. */
  async assertUsable(t: CacheAddress): Promise<void> {
    this.refuseOutOfUse(await this.entry(t));
  }

  private refuseOutOfUse(entry: string): void {
    if (this.outOfUse.has(entry)) throw new Error("Dependency cache entry is out of use");
  }

  private takeOutOfUse(entry: string, error: unknown): void {
    this.outOfUse.add(entry);
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `Dependency cache entry ${basename(entry)} is out of use until a restart: ${reason}`,
    );
  }

  async identity(path: string): Promise<BigIntStats> {
    const { root } = await this.layout();
    return await confinedIO<Promise<BigIntStats>, [{ bigint: true }]>(root, path, lstat, {
      bigint: true,
    });
  }

  /** Makes completed renames and unlinks in a cache directory durable. */
  async syncDirectory(path: string): Promise<void> {
    const { root } = await this.layout();
    const handle = await confinedIO(
      root,
      path,
      open,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Names a published entry by its inode, which a move to trash keeps. */
  async generation(t: CacheAddress, manifestSha256: string): Promise<string | undefined> {
    const entry = await this.entry(t);
    try {
      const info = await this.identity(entry);
      if (!info.isDirectory() || (await this.manifestDigest(entry)) !== manifestSha256)
        return undefined;
      return `linux-v1:${String(info.dev)}:${String(info.ino)}`;
    } catch (error) {
      // A concurrent discard can remove the entry after it was published.
      if (missing(error)) return undefined;
      throw error;
    }
  }

  async stage(assertOpen: () => void = () => undefined): Promise<string> {
    const { staging } = await this.layout();
    assertOpen();
    const path = join(staging, randomBytes(16).toString("hex"));
    this.live.add(path);
    try {
      await confinedIO(staging, path, mkdir, { mode: 0o700, recursive: false });
    } catch (error) {
      this.live.delete(path);
      throw error;
    }
    return path;
  }

  async sweepStaging(): Promise<void> {
    const { root, staging } = await this.layout();
    const children = await confinedIO<Promise<Dirent[]>, [{ withFileTypes: true }]>(
      root,
      staging,
      readdir,
      { withFileTypes: true },
    );
    for (const child of children) {
      const path = join(staging, child.name);
      if (child.isDirectory() && /^[0-9a-f]{32}$/u.test(child.name) && !this.isLive(path))
        await this.removeStage(path);
    }
  }

  async checkEntry(
    t: CacheTuple,
    manifestSha256: string,
    depth: "fast" | "full",
    assertOpen: () => void = () => undefined,
  ): Promise<EntryCheck> {
    let entry: string;
    try {
      entry = await this.entry(t);
    } catch (error) {
      if (error instanceof UnsafeCacheDirectory) return "corrupt";
      throw error;
    }
    this.refuseOutOfUse(entry);
    const { root } = await this.layout();
    const fast = await this.fastCheck(root, entry, manifestSha256);
    assertOpen();
    if (fast !== "valid") {
      this.verified.delete(entry);
      return fast;
    }
    if (depth === "fast" && this.verified.has(entry)) return "valid";
    this.verified.delete(entry);
    const { code } = await runDependencyHelper(this.commands, "verify", [entry]);
    assertOpen();
    if (code === dependencyExit.ok) {
      this.verified.add(entry);
      return "valid";
    }
    if (code === dependencyExit.absent) return "absent";
    if (code === dependencyExit.invalidTree) return "corrupt";
    throw new Error("Dependency cache verification unavailable");
  }

  private async fastCheck(root: string, entry: string, hash: string): Promise<EntryCheck> {
    try {
      const namespace = await inspect(root, dirname(entry));
      if (
        !namespace.isDirectory() ||
        namespace.uid !== this.serviceUid ||
        fileMode(namespace.mode) !== 0o700
      )
        return "corrupt";
      for (const path of [entry, join(entry, "tree"), join(entry, "tree", "node_modules")]) {
        const info = await inspect(root, path);
        if (!info.isDirectory() || info.uid !== this.serviceUid || fileMode(info.mode) !== 0o555)
          return "corrupt";
      }
      return (await this.manifestDigest(entry)) === hash ? "valid" : "corrupt";
    } catch (error) {
      if (missing(error)) return "absent";
      if (error instanceof Error && "code" in error && error.code === "ELOOP") return "corrupt";
      throw error;
    }
  }

  /** Undefined unless the manifest is a private read-only file of the service. */
  async manifestDigest(entry: string): Promise<string | undefined> {
    const digest = createHash("sha256");
    const read = await this.readRecord(entry, "manifest.json", (chunk) => digest.update(chunk));
    return read ? digest.digest("hex") : undefined;
  }

  /** False unless the file beside the tree is a private read-only file of the service. */
  private async readRecord(
    entry: string,
    name: "manifest.json" | typeof usageFile,
    consume: (chunk: Uint8Array) => void,
    cap?: number,
  ): Promise<boolean> {
    const path = join(entry, name);
    if (!(await inspect(entry, path)).isFile()) return false;
    const file = await confinedIO(
      entry,
      path,
      open,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== this.serviceUid || fileMode(info.mode) !== 0o444)
        return false;
      for await (const chunk of readChunks(file.fd, cap)) consume(chunk);
      return true;
    } finally {
      await file.close();
    }
  }

  /**
   * Usage of every tree published in the entry's namespace except the entry itself, which the
   * publish replaces. A tree whose usage cannot be read has unknown usage, so the publish fails
   * rather than risk exceeding the cap.
   */
  private async namespaceUsage(entry: string): Promise<TreeUsage> {
    const { root } = await this.layout();
    const namespace = dirname(entry);
    let children: Dirent[];
    try {
      children = await confinedIO<Promise<Dirent[]>, [{ withFileTypes: true }]>(
        root,
        namespace,
        readdir,
        { withFileTypes: true },
      );
    } catch (error) {
      if (missing(error)) return { bytes: 0, inodes: 0 };
      throw error;
    }
    let bytes = 0;
    let inodes = 0;
    for (const child of children) {
      const sibling = join(namespace, child.name);
      if (sibling === entry) continue;
      if (!child.isDirectory()) throw new Error("Dependency namespace usage unavailable");
      const usage = await this.treeUsage(sibling);
      bytes += usage.bytes;
      inodes += usage.inodes;
    }
    return { bytes, inodes };
  }

  async treeUsage(entry: string): Promise<TreeUsage> {
    return (await this.recordedUsage(entry)) ?? (await this.manifestUsage(entry));
  }

  /** Undefined for a tree published before usage was recorded. */
  private async recordedUsage(entry: string): Promise<TreeUsage | undefined> {
    const chunks: Uint8Array[] = [];
    try {
      const read = await this.readRecord(
        entry,
        usageFile,
        (chunk) => chunks.push(chunk),
        usageRecordCap,
      );
      if (!read) throw new Error("Dependency namespace usage unavailable");
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    return decodeTreeUsage(JSON.parse(text(Buffer.concat(chunks))));
  }

  /** Counts the manifest as it is read, so neither its size nor its parse holds up the process. */
  private async manifestUsage(entry: string): Promise<TreeUsage> {
    const reader = new ManifestUsageReader();
    const add = (chunk: Uint8Array): void => {
      reader.add(chunk);
    };
    if (!(await this.readRecord(entry, "manifest.json", add)))
      throw new Error("Dependency namespace usage unavailable");
    return reader.usage();
  }

  /** Runs one publish under the caps; a namespace cap holds the namespace until it ends. */
  private async capped<T>(entry: string, publish: (limits: TreeLimits) => Promise<T>): Promise<T> {
    if (!namespaceCapped(this.caps))
      return await publish(treeLimits(this.caps, { bytes: 0, inodes: 0 }));
    return await this.namespaces.run(
      dirname(entry),
      async () => await publish(treeLimits(this.caps, await this.namespaceUsage(entry))),
    );
  }

  async discard(t: CacheTuple, assertOpen: () => void = () => undefined): Promise<void> {
    const entry = await this.entry(t);
    const { trash } = await this.layout();
    assertOpen();
    this.refuseOutOfUse(entry);
    await this.moveToTrash(entry, trash);
  }

  /** Returns or rejects only once no helper can still move the entry, or with it out of use. */
  private async moveToTrash(entry: string, trash: string): Promise<void> {
    this.verified.delete(entry);
    const { code, ended } = await runDependencyHelper(this.commands, "discard", [entry, trash]);
    if (!ended) this.takeOutOfUse(entry, new Error("its discard helper may still run"));
    if (code !== dependencyExit.ok) throw new Error("Dependency cache discard unavailable");
  }

  async cleanupStage(staging: string): Promise<void> {
    if (this.kept.has(staging)) return;
    try {
      await this.removeStage(staging);
    } catch {
      console.error("Dependency staging removal failed");
    } finally {
      this.live.delete(staging);
    }
  }

  async removeStage(staging: string): Promise<void> {
    const { staging: stagingRoot } = await this.layout();
    await this.removeChild(stagingRoot, staging, "staging");
    this.live.delete(staging);
  }

  async removeTrash(path: string): Promise<void> {
    await this.removeChild((await this.layout()).trash, path, "trash");
  }

  private async removeChild(parent: string, path: string, kind: string): Promise<void> {
    if (!confinedPath(path, parent) || dirname(path) !== parent)
      throw new Error(`Invalid dependency ${kind} path`);
    await assertDirectoryChain(parent);
    const result = await this.commands.run(
      this.commands.base(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", path], {
        outputMaxBytes: 4096,
        timeoutMs: 60_000,
      }),
    );
    if (result.code !== 0 || result.timedOut || result.outputLimitReached)
      throw new Error(`Dependency ${kind} removal failed`);
  }

  /**
   * Publishes the staged tree. The namespace is held until every process of the helper has ended,
   * and a failure leaves no entry of this fill behind. When either cannot be proven, the entry is
   * out of use and the staging directory is kept.
   */
  async publish(
    t: CacheTuple,
    staging: string,
    paths: string[],
    members: string[],
    signal: AbortSignal,
    assertOpen: () => void = () => undefined,
  ): Promise<FillOutcome> {
    const entry = await this.entry(t);
    const { trash } = await this.layout();
    assertOpen();
    this.publishing.set(staging, entry);
    try {
      return await this.capped(entry, async (limits) => {
        this.refuseOutOfUse(entry);
        this.verified.delete(entry);
        const staged = await this.identity(staging);
        const args = [staging, dirname(entry), t.cacheKey, trash];
        const result = await runDependencyHelper(this.commands, "publish", args, {
          signal,
          body: { inputs: paths, members, limits },
        });
        const outcome = publishOutcome(result, signal);
        if (outcome.ok) this.live.delete(staging);
        else if (result.ended) await this.withdraw(entry, staged, trash);
        else await this.keepStage(entry, staging);
        return outcome;
      });
    } finally {
      this.publishing.delete(staging);
    }
  }

  /** Moves the tree of a failed publish to trash if it had already reached the entry's place. */
  private async withdraw(entry: string, staged: BigIntStats, trash: string): Promise<void> {
    try {
      const placed = await this.identity(entry).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (placed?.ino === staged.ino && placed.dev === staged.dev)
        await this.moveToTrash(entry, trash);
    } catch (error) {
      this.takeOutOfUse(entry, error);
    }
  }

  /**
   * Gives the staging directory another name, so that a helper that still runs finds nothing to
   * publish. It is kept, whatever its name, because the helper may still use it.
   */
  private async keepStage(entry: string, staging: string): Promise<void> {
    this.takeOutOfUse(entry, new Error("its publish helper may still run"));
    this.kept.add(staging);
    const renamed = join(dirname(staging), randomBytes(16).toString("hex"));
    this.live.add(renamed);
    try {
      await confinedIO(dirname(staging), staging, rename, renamed);
    } catch {
      // Either the tree is already in the entry's place, or its helper can still put it there.
      this.live.delete(renamed);
    }
  }

  /**
   * Undefined for an entry that is absent or out of use: a helper may still move an entry that is
   * out of use, so no container is given its tree, not even to restore a view it had before.
   */
  async viewSources(views: DependencyViews): Promise<
    | {
        root: string;
        members: { path: string; source: string }[];
      }
    | undefined
  > {
    const entry = await this.entry(views);
    if (this.outOfUse.has(entry)) return undefined;
    const layout = await this.layout();
    const tree = join(entry, "tree");
    const root = join(tree, "node_modules");
    try {
      for (const path of [dirname(entry), entry, tree, root]) {
        if (!(await inspect(layout.root, path)).isDirectory())
          throw new Error("Dependency view source is not a real directory");
      }
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    const members: { path: string; source: string }[] = [];
    for (const path of views.members) {
      if (!dependencyMemberPath(path)) throw new Error("Invalid dependency member path");
      const source = await memberSource(tree, path);
      if (source !== undefined) members.push({ path, source });
    }
    return { root, members };
  }
}

async function memberSource(tree: string, path: string): Promise<string | undefined> {
  let source = tree;
  try {
    for (const part of [...path.split("/"), "node_modules"]) {
      source = join(source, part);
      if (!(await inspect(tree, source)).isDirectory()) return undefined;
    }
    return source;
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function unsigned(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A helper that reported success has published, whether or not its lease ended meanwhile. */
function publishOutcome(
  { code, stdout }: DependencyHelperResult,
  signal: AbortSignal,
): FillOutcome {
  const published = code === dependencyExit.ok ? publishResult(stdout) : undefined;
  if (published !== undefined) return published;
  if (signal.aborted)
    return { ok: false, reason: "aborted", detail: "Dependency fill was aborted" };
  if (code === dependencyExit.quota)
    return {
      ok: false,
      reason: "quota",
      detail: "Dependency tree exceeds the dependency cache cap",
    };
  if (code === dependencyExit.invalidTree)
    return { ok: false, reason: "build_failed", detail: "Invalid prepared dependency tree" };
  return { ok: false, reason: "unavailable", detail: "Dependency publish unavailable" };
}

function publishResult(stdout: Uint8Array): FillOutcome | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text(stdout));
  } catch {
    return undefined;
  }
  if (!record(value)) return undefined;
  const { manifestSha256, bytes, inodes } = value;
  if (
    typeof manifestSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(manifestSha256) ||
    !unsigned(bytes) ||
    !unsigned(inodes)
  )
    return undefined;
  return { ok: true, manifestSha256, bytes, inodes };
}

export async function stageInputs(
  staging: string,
  inputs: ValidatedInputs,
  assertOpen: () => void,
): Promise<string[]> {
  const tree = join(staging, "tree");
  await confinedIO(staging, tree, mkdir, { mode: 0o700, recursive: false });
  assertOpen();
  await confinedIO(staging, join(staging, "cache"), mkdir, { mode: 0o700, recursive: false });
  const files = new Map<string, Uint8Array>([
    ["bun.lock", inputs.lockfile.bytes],
    ["package.json", inputs.rootManifest],
  ]);
  for (const { path, manifest } of inputs.members) {
    if (!dependencyMemberPath(path)) throw new Error("Invalid dependency member path");
    files.set(`${path}/package.json`, manifest);
  }
  for (const { path, bytes } of inputs.patches) {
    if (!patchPath(path)) throw new Error("Invalid patch path");
    files.set(path, bytes);
  }
  for (const [path, bytes] of files) {
    const leaf = join(tree, path);
    assertOpen();
    await confinedIO(staging, dirname(leaf), mkdir, { recursive: true, mode: 0o700 });
    assertOpen();
    await confinedIO(tree, leaf, writeFile, bytes, { flag: "wx", mode: 0o600 });
  }
  return [...files.keys()];
}
