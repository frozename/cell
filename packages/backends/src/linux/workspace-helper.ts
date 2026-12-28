import { KeyedSet } from "@cell/contract/untrusted";
import { SyncLeaseInvalid, SyncQuota, SyncReject, SyncUnavailable } from "@cell/executor";
import { exit } from "node:process";
import { setImmediate } from "node:timers/promises";

import type { Identity, WorkspaceFilesystem } from "./workspace-fs.js";
import type { InstallEntry, WorkspaceBatch } from "./workspace-protocol.js";

import { isSafeId } from "./validation.js";
import { StoreClones } from "./workspace-clone.js";
import { linuxWorkspaceFilesystem } from "./workspace-fs.js";
import { WorkspaceInput } from "./workspace-input.js";
import { readManagedViews } from "./workspace-inspect-input.js";
import { inspectWorkspace } from "./workspace-inspect.js";
import {
  batchExit,
  inspectionOutputMaxBytes,
  maxBatchEntries,
  readinessFrame,
} from "./workspace-protocol.js";
import { revalidationVerdict } from "./workspace-revalidate.js";
import { WorkspaceRemovalTree } from "./workspace-source.js";
import {
  runTreeCommand,
  type TreeCommand,
  workspaceMoveAction,
  workspaceTreeAction,
} from "./workspace-tree.js";

function target(path: string): { parts: string[]; name: string } {
  const parts = path.split("/");
  const name = parts.pop();
  if (name === undefined) throw new SyncReject();
  return { parts, name };
}

/**
 * The paths that lie below no other one. Removing these removes the rest with them, so no
 * directory a removal leaves dirty is itself removed, and the path to each subtree is opened once.
 * Last first, as the batch orders them.
 */
function outermost(paths: readonly string[]): string[] {
  // NUL is in no path and sorts before every name, so what lies below a path directly follows it.
  const ordered = paths.map((path) => path.replaceAll("/", "\0")).sort();
  const kept: string[] = [];
  let last: string | undefined;
  for (const path of ordered) {
    if (last !== undefined && path.startsWith(last)) continue;
    kept.push(path.replaceAll("\0", "/"));
    last = `${path}\0`;
  }
  return kept.toReversed();
}

class MarkerlessFailure extends Error {}

interface HelperOptions {
  readonly argv?: readonly string[];
  readonly readInput?: () => ReadableStream<Uint8Array>;
  readonly removalEntryLimit?: number;
}

class WorkspaceTransaction {
  private readonly input: WorkspaceInput;
  private readonly fs: WorkspaceFilesystem;
  private readonly removalEntryLimit: number | undefined;
  // Set only for a batch that carries content store sources; every other batch stages, and
  // announces its readiness, exactly as before.
  private clones: StoreClones | undefined;

  constructor(fs: WorkspaceFilesystem, options: HelperOptions) {
    this.fs = fs;
    this.input = new WorkspaceInput(options.readInput?.());
    this.removalEntryLimit = options.removalEntryLimit;
  }

  private async permit(): Promise<void> {
    await Bun.write(Bun.stdout, readinessFrame(this.clones?.reflinked));
    await this.input.beginPublication();
  }

  private async permitPublish(stageFd: number, parentFd: number, key: string): Promise<void> {
    await this.permit();
    await this.fs.markPublish(stageFd, parentFd, key);
  }

  /**
   * Removes `paths` and records each removal's parent in `dirty` without flushing it, so a
   * directory both removed from and renamed into is flushed once.
   */
  private async removePaths(
    workspaceFd: number,
    paths: readonly string[],
    managedViews: readonly string[],
    dirty: KeyedSet<string>,
  ): Promise<void> {
    if (paths.length === 0) return;
    // Under `podman unshare` the mount check cannot see the container's view
    // binds at <member>/node_modules, so refuse before the first removal any
    // path that is a managed view or an ancestor of one. The root view and the
    // root VCS directory are always managed; the remove path schema already
    // forbids protected components, so equality on their names suffices.
    for (const path of paths) {
      for (const view of ["node_modules", ".git", ...managedViews]) {
        if (path === view || view.startsWith(`${path}/`)) throw new SyncReject();
      }
    }
    const { dev } = await this.fs.entryStat(workspaceFd);
    const id = await this.fs.mountId(workspaceFd);
    const subtrees = outermost(paths);
    const tree = new WorkspaceRemovalTree(
      this.fs,
      { dev, id },
      () => {
        this.input.check();
      },
      // The limit is on content the plan does not name.
      (this.removalEntryLimit ?? maxBatchEntries) + paths.length - subtrees.length,
    );
    for (const path of subtrees) {
      await setImmediate();
      this.input.check();
      const { parts, name } = target(path);
      const parentFd = this.fs.pathParent(workspaceFd, parts);
      if (parentFd < 0) continue;
      try {
        await tree.checkMount(parentFd);
        await tree.remove(parentFd, name);
        dirty.add(parts.join("/"));
      } finally {
        this.fs.closeFd(parentFd);
      }
    }
  }

  private async syncDirectories(workspaceFd: number, keys: Iterable<string>): Promise<void> {
    for (const key of keys) {
      const dirFd = this.fs.pathParent(workspaceFd, key === "" ? [] : key.split("/"));
      if (dirFd < 0) throw new SyncReject();
      try {
        await this.fs.syncDirectory(dirFd);
      } finally {
        this.fs.closeFd(dirFd);
      }
    }
  }

  /**
   * Best-effort flush on a failure path: each directory on its own, so one that is gone or
   * cannot be reopened does not stop the rest, and none of their errors replaces the
   * failure being reported.
   */
  private async syncDirectoriesQuietly(workspaceFd: number, keys: Iterable<string>): Promise<void> {
    for (const key of keys) await this.syncDirectories(workspaceFd, [key]).catch(() => undefined);
  }

  /** Removal without installs: the removal parents are flushed once all removals are done. */
  private async removeAndSync(
    workspaceFd: number,
    paths: readonly string[],
    managedViews: readonly string[],
  ): Promise<void> {
    const dirty = new KeyedSet<string>();
    try {
      await this.removePaths(workspaceFd, paths, managedViews, dirty);
    } catch (error) {
      await this.syncDirectoriesQuietly(workspaceFd, dirty);
      throw error;
    }
    await this.syncDirectories(workspaceFd, dirty);
  }

  private async prepareEntry(
    batchFd: number,
    entry: InstallEntry,
    key: string,
    owner: Identity,
  ): Promise<void> {
    await this.input.expectEntry(entry);
    if (entry.type === "file") {
      const { source } = entry;
      if (
        source !== undefined &&
        (await this.clones?.stage(batchFd, key, { ...entry, source }, owner)) === true
      ) {
        // The bytes are sent with every entry, for a batch that cannot clone.
        await this.input.skip(entry.size);
        return;
      }
      // The file's mtime is set through its write descriptor, ahead of its fsync.
      const bytes = this.input.bytes(entry.size);
      await this.fs.stageFile(batchFd, key, entry.mode, owner, bytes, entry.mtime);
      return;
    }
    if (entry.type === "directory") await this.fs.stageDirectory(batchFd, key, owner);
    if (entry.type === "symlink") this.fs.stageLink(batchFd, key, entry.link, owner);
    this.fs.setTimestamp(batchFd, key, entry.mtime);
  }

  private publishEntry(
    batchFd: number,
    workspaceFd: number,
    entry: InstallEntry,
    key: string,
    dirty: KeyedSet<string>,
  ): void {
    const { parts, name } = target(entry.path);
    const parentFd = parts.length === 0 ? workspaceFd : this.fs.pathParent(workspaceFd, parts);
    if (parentFd < 0) throw new SyncReject();
    try {
      if (entry.type === "directory") {
        const existingFd = this.fs.childDirectory(parentFd, name);
        if (existingFd !== undefined) {
          this.fs.closeFd(existingFd);
          return;
        }
      }
      this.fs.moveEntry(batchFd, key, parentFd, name);
      dirty.add(parts.join("/"));
    } finally {
      if (parentFd !== workspaceFd) this.fs.closeFd(parentFd);
    }
  }

  private async finishDirectory(
    workspaceFd: number,
    entry: InstallEntry,
    dirty: KeyedSet<string>,
  ): Promise<void> {
    const { parts, name } = target(entry.path);
    const parentFd = this.fs.pathParent(workspaceFd, parts);
    if (parentFd < 0) throw new SyncReject();
    try {
      const dirFd = this.fs.childDirectory(parentFd, name);
      if (dirFd === undefined) throw new SyncReject();
      try {
        await this.fs.directoryMode(dirFd, entry.mode);
        await this.syncAfter(dirFd, entry.path, dirty, () => {
          this.input.check();
          this.fs.setTimestamp(parentFd, name, entry.mtime);
        });
      } finally {
        this.fs.closeFd(dirFd);
      }
    } finally {
      this.fs.closeFd(parentFd);
    }
  }

  /**
   * Runs `step` on a directory that already has its final mode, then flushes it through
   * `dirFd`. The flush runs when `step` throws too: once the mode is 000, reopening by path
   * fails with EACCES, so this descriptor is the only way left to flush the renames into the
   * directory, which syncUnfinished leaves to it. On that path a failed flush does not
   * replace the step's error.
   */
  private async syncAfter(
    dirFd: number,
    path: string,
    dirty: KeyedSet<string>,
    step: () => void,
  ): Promise<void> {
    try {
      step();
    } catch (error) {
      await this.fs.syncDirectory(dirFd).then(
        () => dirty.delete(path),
        () => undefined,
      );
      throw error;
    }
    await this.fs.syncDirectory(dirFd);
    dirty.delete(path);
  }

  private async applyBatch(
    batchFd: number,
    workspaceFd: number,
    batch: WorkspaceBatch,
    owner: Identity,
    permit: () => Promise<void>,
  ): Promise<void> {
    const ordered = batch.install.map((entry, i) => ({ entry, key: String(i) }));
    const directories = ordered.filter(({ entry }) => entry.type === "directory");
    directories.sort((a, b) => a.entry.path.split("/").length - b.entry.path.split("/").length);
    for (const { entry, key } of ordered) await this.prepareEntry(batchFd, entry, key, owner);
    // Ordering argument. (1) One syncfs (kernel 5.8 or later; otherwise each file was
    // fsynced through its own write descriptor while staging) makes every staged byte and
    // inode durable before the publish marker (inside permit) or any rename exists. (2) The
    // removals follow, then the renames. Each rename replaces one entry atomically, so a
    // crash leaves each entry old or new, never torn. The batch as a whole is NOT old-or-new:
    // a crash before success is reported leaves the marker pending, and recovery does not
    // replay the batch; it expires the lease. Removals therefore need not be durable before
    // the renames, only before success is reported. (3) The directory fsyncs after all
    // mutations, one per distinct directory a removal or a rename changed, make them durable
    // before the helper reports success and the marker is cleared: first, by path, the
    // directories no directory entry finishes, then each directory entry, deepest first,
    // through its open descriptor once its final mode is set.
    this.fs.syncStaged(batchFd);
    await permit();
    const dirty = new KeyedSet<string>();
    try {
      await this.removePaths(workspaceFd, batch.remove, batch.managedViews, dirty);
      await this.publishAll(
        batchFd,
        workspaceFd,
        [...directories, ...ordered.filter(({ entry }) => entry.type !== "directory")],
        dirty,
      );
      await this.syncUnfinished(workspaceFd, dirty, directories);
      for (const { entry } of directories.reverse()) {
        this.input.check();
        await this.finishDirectory(workspaceFd, entry, dirty);
      }
    } catch (error) {
      await this.syncDirectoriesQuietly(workspaceFd, dirty);
      throw error;
    }
  }

  /**
   * Flushes, by path, every dirty directory that no directory entry finishes, before any
   * entry takes its final mode. Afterwards an ancestor may be 000: reopening a directory
   * under it fails with EACCES without DAC override, and by then its new names are
   * published. Each finished directory flushes itself through its open descriptor.
   */
  private async syncUnfinished(
    workspaceFd: number,
    dirty: KeyedSet<string>,
    directories: readonly { readonly entry: InstallEntry }[],
  ): Promise<void> {
    const finished = new KeyedSet(directories.map(({ entry }) => entry.path));
    const unfinished = [...dirty].filter((key) => !finished.has(key));
    await this.syncDirectories(workspaceFd, unfinished);
    for (const key of unfinished) dirty.delete(key);
  }

  private async publishAll(
    batchFd: number,
    workspaceFd: number,
    entries: readonly { readonly entry: InstallEntry; readonly key: string }[],
    dirty: KeyedSet<string>,
  ): Promise<void> {
    for (const { entry, key } of entries) {
      await setImmediate();
      this.input.check();
      this.publishEntry(batchFd, workspaceFd, entry, key, dirty);
    }
  }

  private async applyStagedBatch(
    stageFd: number,
    key: string,
    workspaceFd: number,
    batch: WorkspaceBatch,
    owner: Identity,
    permit: () => Promise<void>,
  ): Promise<void> {
    const batchFd = this.fs.openBatch(stageFd, key);
    try {
      // Before staging, so a mismatch is refused before anything is made durable.
      await this.fs.assertSameMount(workspaceFd, stageFd, batchFd);
      await this.applyBatch(batchFd, workspaceFd, batch, owner, permit);
    } finally {
      this.fs.closeFd(batchFd);
    }
  }

  private async removeOnly(
    parentFd: number,
    workspaceFd: number,
    key: string,
    paths: readonly string[],
    managedViews: readonly string[],
    track: boolean,
  ): Promise<void> {
    await this.permit();
    let stageFd: number | undefined;
    let markerless = false;
    try {
      if (track) {
        try {
          stageFd = await this.fs.markerStage(parentFd);
          await this.fs.markPublish(stageFd, parentFd, key);
        } catch (error) {
          if (!(error instanceof SyncUnavailable) || !error.message.endsWith("ENOSPC")) throw error;
          markerless = true;
        }
      }
      try {
        await this.removeAndSync(workspaceFd, paths, managedViews);
      } catch (error) {
        if (markerless) throw new MarkerlessFailure();
        throw error;
      }
    } finally {
      if (stageFd !== undefined) this.fs.closeFd(stageFd);
    }
  }

  async apply(path: string, key: string, trackPublish: boolean): Promise<void> {
    const batch = await this.input.readBatch();
    const workspace = this.fs.openWorkspace(path);
    try {
      if (batch.install.length === 0) {
        await this.removeOnly(
          workspace.parentFd,
          workspace.workspaceFd,
          key,
          batch.remove,
          batch.managedViews,
          trackPublish,
        );
        return;
      }
      // A clone may need no new blocks, but the batch is budgeted as if every file were written,
      // so a batch is admitted or refused exactly as it would be without sources.
      await this.fs.preflight(workspace, {
        bytes: batch.bytes,
        entries: batch.install.length + Number(trackPublish),
      });
      if (batch.install.some((entry) => entry.type === "file" && entry.source !== undefined))
        this.clones = new StoreClones(this.fs);
      const owner = await this.fs.workspaceOwner(workspace.workspaceFd);
      const stageFd = await this.fs.openStage(workspace.parentFd, key);
      try {
        const permit = (): Promise<void> =>
          trackPublish ? this.permitPublish(stageFd, workspace.parentFd, key) : this.permit();
        await this.applyStagedBatch(
          stageFd,
          key,
          workspace.workspaceFd,
          batch,
          owner,
          permit,
        ).catch(async (error: unknown) => {
          await this.fs.sweepBatch(stageFd, key).catch(() => undefined);
          throw error;
        });
        await this.fs.sweepBatch(stageFd, key);
        this.input.check();
      } finally {
        this.fs.closeFd(stageFd);
      }
    } finally {
      this.fs.closeFd(workspace.workspaceFd);
      this.fs.closeFd(workspace.parentFd);
    }
  }
}

/**
 * A landed adoption renamed the donor's tree away, so the donor's own removal never runs. Its
 * stage residue and publish marker are swept here by the donor key, the key this launch was
 * given, in the same helper process as the rename. The rename has already landed, so a failed
 * sweep never fails the adoption: the stale-claim pass sweeps the donor key again before the
 * donor's claim turns terminal.
 */
async function sweepAdoptedDonor(
  fs: WorkspaceFilesystem,
  parentFd: number,
  key: string,
): Promise<void> {
  try {
    await fs.sweepStage(parentFd, key);
    await fs.publishMarker(parentFd, key, true);
  } catch {
    // Left to the stale-claim pass.
  }
}

/**
 * The revalidate action's publish-marker check, run in the same launch before the tree walk:
 * `markerParent` names the directory whose stage holds the lease's marker, and none means the
 * lease has no tree position, so it has no marker either. A marker that is present, or that
 * cannot be checked, reports pending: an unproven marker is never read as absent.
 */
async function publishPending(
  fs: WorkspaceFilesystem,
  markerParent: string | undefined,
  key: string,
): Promise<boolean> {
  if (markerParent === undefined) return false;
  if (!markerParent.startsWith("/")) throw new SyncReject();
  try {
    const parentFd = fs.openParent(markerParent);
    try {
      return await fs.publishMarker(parentFd, key, false);
    } finally {
      fs.closeFd(parentFd);
    }
  } catch {
    return true;
  }
}

/** A sync inspection, or a revalidation that first proves no publish marker is pending. */
async function inspectAction(
  fs: WorkspaceFilesystem,
  { path, key, ids }: { readonly path: string; readonly key: string; readonly ids: string[] },
  action: "inspect" | "revalidate",
  inspect: typeof inspectWorkspace,
): Promise<number> {
  if (action === "revalidate" && (await publishPending(fs, ids[0], key))) return batchExit.pending;
  await inspect(fs, path, undefined, undefined, action === "revalidate" ? "revalidate" : "sync");
  return 0;
}

/** A tree move; a landed adoption then sweeps the donor's stage key in the same launch. */
async function moveAction(
  fs: WorkspaceFilesystem,
  parentFd: number,
  { path, key, ids }: { readonly path: string; readonly key: string; readonly ids: string[] },
  action: "adopt-tree" | "quarantine-tree",
  command: TreeCommand,
): Promise<number> {
  const code = await workspaceMoveAction(fs, parentFd, path, action, ids, command);
  if (action === "adopt-tree") await sweepAdoptedDonor(fs, parentFd, key);
  return code;
}

/** The revalidation walk, held in memory so its verdict is known before anything moves. */
async function walkedRows(
  fs: WorkspaceFilesystem,
  path: string,
  inspect: typeof inspectWorkspace,
): Promise<string> {
  const chunks: string[] = [];
  let bytes = 0;
  const hold = (chunk: string): Promise<void> => {
    bytes += Buffer.byteLength(chunk);
    // A walk the node could not read back in full is never renamed.
    if (bytes > inspectionOutputMaxBytes) throw new SyncQuota();
    chunks.push(chunk);
    return Promise.resolve();
  };
  await inspect(fs, path, undefined, hold, "revalidate");
  return chunks.join("");
}

/**
 * The adopting acquire's one launch: the revalidate action's publish-marker check and
 * no-follow walk, then, only when the walk's own rows hold no taint and no unproven row, the
 * adopt-tree action's exclusive rename and donor sweep. The rows reach stdout before the
 * rename so the node recomputes the verdict against the stored manifest, which only decides
 * clean against drift. Every exit before the rename (pending, a walk failure, a refusal)
 * proves nothing moved; a failed rename exits adoptFailed, because it may have landed before
 * it reported. The marker is checked under the move's parent, the only layout this serves.
 */
async function revalidateAdoptAction(
  fs: WorkspaceFilesystem,
  parentFd: number,
  { path, key, ids }: { readonly path: string; readonly key: string; readonly ids: string[] },
  command: TreeCommand,
  {
    inspect,
    input,
  }: { readonly inspect: typeof inspectWorkspace; readonly input: ReadableStream<Uint8Array> },
): Promise<number> {
  const [from, to] = ids;
  if (
    ids.length !== 2 ||
    from === undefined ||
    to === undefined ||
    !isSafeId(from) ||
    !isSafeId(to)
  )
    throw new SyncReject();
  const managedViews = await readManagedViews(input);
  if (await publishPending(fs, path, key)) return batchExit.pending;
  const rows = await walkedRows(fs, `${path}/${from}`, inspect);
  await Bun.write(Bun.stdout, rows);
  const verdict = await revalidationVerdict(Buffer.from(rows), [], managedViews);
  if (verdict.verdict === "tainted" || verdict.verdict === "unproven") return batchExit.refused;
  try {
    await workspaceMoveAction(fs, parentFd, path, "adopt-tree", [from, to], command);
  } catch (error) {
    reportDiagnostic(error);
    return batchExit.adoptFailed;
  }
  await sweepAdoptedDonor(fs, parentFd, key);
  return 0;
}

async function run(
  fs: WorkspaceFilesystem,
  command: TreeCommand,
  inspect: typeof inspectWorkspace,
  options: HelperOptions,
): Promise<number> {
  const [action, path, key, ...ids] = options.argv ?? Bun.argv.slice(2);
  if (path === undefined || key === undefined || !/^[a-f0-9]{64}$/.test(key))
    throw new SyncReject();
  if (action === "apply" || action === "publish") {
    await new WorkspaceTransaction(fs, options).apply(path, key, action === "publish");
    return 0;
  }
  if (action === "inspect" || action === "revalidate")
    return await inspectAction(fs, { path, key, ids }, action, inspect);
  const parentFd = fs.openParent(path);
  try {
    if (action === "measure-tree" || action === "remove-tree")
      return await workspaceTreeAction(
        fs,
        parentFd,
        path,
        action,
        // A slot layout keeps the workspace under the slot directory, so the walked name is not
        // always the lease id. The batch key stays the lease-derived hash either way.
        ids[0],
        command,
      );
    if (action === "adopt-tree" || action === "quarantine-tree")
      return await moveAction(fs, parentFd, { path, key, ids }, action, command);
    if (action === "revalidate-adopt")
      return await revalidateAdoptAction(fs, parentFd, { path, key, ids }, command, {
        inspect,
        input: options.readInput?.() ?? Bun.stdin.stream(),
      });
    if (action === "pending" || action === "clear")
      return (await fs.publishMarker(parentFd, key, action === "clear")) ? 1 : 0;
    if (action !== "sweep") throw new SyncReject();
    await fs.sweepStage(parentFd, key);
    return 0;
  } finally {
    fs.closeFd(parentFd);
  }
}

function reportDiagnostic(error: unknown): void {
  if (error instanceof SyncUnavailable) console.error(error.message);
  else if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z0-9_]{1,32}$/.test(error.code)
  )
    console.error(`workspace filesystem: ${error.code}`);
  else console.error("workspace helper operation failed");
}

export async function workspaceHelperMain(
  filesystem: () => WorkspaceFilesystem,
  command: TreeCommand = runTreeCommand,
  inspect: typeof inspectWorkspace = inspectWorkspace,
  options: HelperOptions = {},
): Promise<void> {
  try {
    exit(await run(filesystem(), command, inspect, options));
  } catch (error) {
    if (error instanceof MarkerlessFailure) exit(batchExit.unproven);
    if (error instanceof SyncReject) exit(batchExit.reject);
    if (error instanceof SyncLeaseInvalid) exit(batchExit.cancelled);
    if (error instanceof SyncQuota) exit(batchExit.quota);
    reportDiagnostic(error);
    exit(batchExit.unavailable);
  }
}

if (import.meta.main) await workspaceHelperMain(linuxWorkspaceFilesystem);
