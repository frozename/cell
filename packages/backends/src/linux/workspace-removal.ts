import { WorkspaceMoveUnsettled, type WorkspaceTreeUsage } from "@cell/executor";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { BackendConfigError } from "./backend-config-error.js";
import { confinedIO } from "./dependency-cache.js";
import { podmanFailure } from "./process.js";
import { realPath, safeLeaseName, text } from "./validation.js";
import { helperArguments, workspaceMarkerAction } from "./workspace-helper-process.js";
import { commandMoveRunner, type MoveExit, type MoveRunner } from "./workspace-move-process.js";
import { inspectionOutputMaxBytes } from "./workspace-protocol.js";
import { absentTreeExit, STAGE_LEAF } from "./workspace-tree.js";

/** Where a lease's tree lives: the parent directory and the walked directory name. */
export interface WorkspaceTreePosition {
  readonly parent: string;
  readonly tree: string;
  /** The slot that holds the tree, in a slot layout. */
  readonly slot?: string;
}

export interface WorkspaceRemovalLayout {
  readonly position: (
    leaseId: string,
  ) => Promise<WorkspaceTreePosition | undefined> | WorkspaceTreePosition | undefined;
  readonly stageParents?: () => readonly string[] | undefined;
  /** Told of a slot whose tree a helper may still remove or move, before the operation rejects. */
  readonly unsettled?: (slot: string, error: Error) => void;
}

export class WorkspaceRemoval {
  private readonly workspaceRoot: string;
  private readonly launcher: HelperLauncher;
  private readonly command: (argv: readonly string[]) => CommandRequest;
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly treeTimeoutMs: number;
  private readonly runMove: MoveRunner;
  private readonly position: (
    leaseId: string,
  ) => Promise<WorkspaceTreePosition | undefined> | WorkspaceTreePosition | undefined;
  private readonly stageParents: (() => readonly string[] | undefined) | undefined;
  private readonly unsettled: ((slot: string, error: Error) => void) | undefined;

  /**
   * `position` locates a lease's tree; a slot layout resolves it through the lease
   * binding and returns undefined for a lease that has no tree at all. `runMove`
   * runs the rename helpers; without one they go through `run`, which cannot prove
   * a timed-out helper's process group is gone.
   */
  constructor(
    workspaceRoot: string,
    launcher: HelperLauncher,
    command: (argv: readonly string[]) => CommandRequest,
    run: (request: CommandRequest) => Promise<CommandResult>,
    treeTimeoutMs = 300_000,
    runMove: MoveRunner = commandMoveRunner(run),
    layout?: WorkspaceRemovalLayout,
  ) {
    if (!Number.isSafeInteger(treeTimeoutMs) || treeTimeoutMs <= 0)
      throw new BackendConfigError(
        "INVALID_OPTION",
        "workspace GC deadline must be a positive integer",
      );
    this.workspaceRoot = workspaceRoot;
    this.launcher = launcher;
    this.command = command;
    this.run = run;
    this.treeTimeoutMs = treeTimeoutMs;
    this.runMove = runMove;
    this.position =
      layout?.position ??
      ((leaseId: string): WorkspaceTreePosition => ({ parent: this.workspaceRoot, tree: leaseId }));
    this.stageParents = layout?.stageParents;
    this.unsettled = layout?.unsettled;
  }

  /** Sweep every configured location, or the one staging parent a layout without a pool exposes. */
  private async sweepStages(leaseId: string, stageTimeoutMs: number): Promise<void> {
    const parents = this.stageParents?.();
    if (parents === undefined) {
      await this.removeFrom(leaseId, stageTimeoutMs, await realPath(this.workspaceRoot), undefined);
      return;
    }
    for (const parent of new Set(parents)) await this.sweepStageIn(parent, leaseId, stageTimeoutMs);
  }

  /** The lease's tree position, or undefined when the lease has no tree at all. */
  private async place(leaseId: string): Promise<WorkspaceTreePosition | undefined> {
    safeLeaseName(leaseId);
    const position = await this.position(leaseId);
    if (position === undefined) return undefined;
    return { ...position, parent: await realPath(position.parent) };
  }

  /**
   * The resolved `.quarantine` directory, or undefined only when ENOENT proves
   * no tree was ever quarantined. Any other failure (an unresolvable root, a
   * non-directory or link entry, a permission error) rejects: the caller must
   * treat it as unknown and retry, never as absence.
   */
  private async quarantineParent(): Promise<string | undefined> {
    const root = await realPath(this.workspaceRoot);
    const path = join(root, ".quarantine");
    try {
      // The path is a fixed child of the resolved, node-owned workspace root.
      if (!(await confinedIO(root, path, lstat)).isDirectory())
        throw new Error("workspace quarantine is not a directory");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
    return await realPath(path);
  }

  /**
   * True when a tree is parked under this id's quarantine leaf. An unresolvable
   * `.quarantine` proves nothing was ever quarantined; any other failure rejects,
   * and a caller holding a slot on this lease's account keeps the hold rather than
   * releasing it on doubt.
   */
  async hasQuarantinedTree(leaseId: string): Promise<boolean> {
    safeLeaseName(leaseId);
    const parent = await this.quarantineParent();
    if (parent === undefined) return false;
    try {
      // The leaf is a fixed child of the resolved quarantine directory.
      await confinedIO(parent, join(parent, leaseId), lstat);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    }
  }

  private async treeCommand(
    action: "measure-tree" | "sweep",
    position: WorkspaceTreePosition,
    leaseId: string,
    timeoutMs: number,
  ): Promise<CommandResult> {
    // The batch key stays the lease-derived hash in every layout. A sweep walks
    // the fixed stage name under the parent; the tree actions walk the slot
    // layout's name, which is not always the lease id.
    const treeName = action === "sweep" ? undefined : position.tree;
    return await this.run({
      ...this.command(helperArguments(this.launcher, action, position.parent, leaseId, treeName)),
      timeoutMs,
      outputMaxBytes: 4096,
    });
  }

  private async measureAt(
    position: WorkspaceTreePosition,
    leaseId: string,
  ): Promise<WorkspaceTreeUsage | undefined> {
    const result = await this.treeCommand("measure-tree", position, leaseId, this.treeTimeoutMs);
    if (result.timedOut || result.outputLimitReached)
      throw podmanFailure("Podman workspace measurement", result);
    if (result.code === absentTreeExit) return undefined;
    if (result.code !== 0) throw podmanFailure("Podman workspace measurement", result);
    const match = /^(\d+)\t(\d+)\n$/u.exec(text(result.stdout));
    const bytes = Number(match?.[1]);
    const inodes = Number(match?.[2]);
    if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(inodes))
      throw new Error("Invalid Linux workspace measurement");
    return { bytes, inodes };
  }

  /**
   * Sweep this id's stage residue and publish marker, then remove its tree. Each
   * step is skipped when its parent is unknown: a forgotten lease has no stage of
   * its own left to sweep, and a tree already gone or quarantined has nothing to
   * walk.
   */
  private async removeFrom(
    leaseId: string,
    stageTimeoutMs: number,
    sweepParent: string | undefined,
    tree: WorkspaceTreePosition | undefined,
  ): Promise<void> {
    if (sweepParent !== undefined) {
      const swept = await this.treeCommand(
        "sweep",
        { parent: sweepParent, tree: leaseId },
        leaseId,
        stageTimeoutMs,
      );
      if (swept.code !== 0 || swept.timedOut || swept.outputLimitReached)
        throw podmanFailure("Podman workspace stage removal", swept);
      await workspaceMarkerAction(
        this.launcher,
        "clear",
        sweepParent,
        leaseId,
        this.command,
        this.run,
        stageTimeoutMs,
      );
    }
    if (tree !== undefined) await this.removeAt(tree, leaseId, this.treeTimeoutMs);
  }

  private async removeAt(
    tree: WorkspaceTreePosition,
    leaseId: string,
    timeoutMs: number,
  ): Promise<void> {
    await this.settled(
      tree.slot,
      this.move("Podman workspace removal", "remove-tree", tree.parent, leaseId, undefined, {
        treeName: tree.tree,
        timeoutMs,
      }),
    );
  }

  /** Reports the slot of a change whose helper was not seen to end, however the lease goes on. */
  private async settled(slot: string | undefined, change: Promise<void>): Promise<void> {
    try {
      await change;
    } catch (error) {
      if (slot !== undefined && error instanceof WorkspaceMoveUnsettled)
        this.unsettled?.(slot, error);
      throw error;
    }
  }

  /**
   * Removes the whole stage under a slot no lease is bound to, whichever lease left it. Staged
   * entries can belong to a subordinate uid, so only the helper's user namespace can remove them.
   * Past the deadline the helper's process group is stopped. When every process of it is seen to
   * be gone, the helper cannot act on a stage created later; otherwise this rejects with
   * WorkspaceMoveUnsettled, and the caller must keep the slot out of use.
   */
  async clearStage(parent: string, leaseId: string, timeoutMs: number): Promise<void> {
    safeLeaseName(leaseId);
    await this.move(
      "Podman workspace stage removal",
      "remove-tree",
      await realPath(parent),
      leaseId,
      undefined,
      { treeName: STAGE_LEAF, timeoutMs },
    );
  }

  async measure(leaseId: string): Promise<WorkspaceTreeUsage | undefined> {
    const position = await this.place(leaseId);
    // A lease without a tree reports absent, the same as a tree the walk never finds.
    if (position === undefined) return undefined;
    return await this.measureAt(position, leaseId);
  }

  /** The lease's own staging parent, whose stage holds its publish marker; undefined for no tree. */
  async markerParent(leaseId: string): Promise<string | undefined> {
    return (await this.place(leaseId))?.parent;
  }

  /** True when the lease's own staging parent holds an unfinished publish marker. */
  async hasUnfinishedPublish(leaseId: string, stageTimeoutMs: number): Promise<boolean> {
    const parent = await this.markerParent(leaseId);
    if (parent === undefined) return false;
    return await workspaceMarkerAction(
      this.launcher,
      "pending",
      parent,
      leaseId,
      this.command,
      this.run,
      stageTimeoutMs,
    );
  }

  /**
   * Sweep only this id's stage residue and publish marker under an explicit parent directory;
   * never a tree. The in-place adoption uses this to sweep the donor's residue under the slot
   * the transfer just named, after the donor's binding is gone.
   */
  async sweepStageIn(parent: string, leaseId: string, stageTimeoutMs: number): Promise<void> {
    safeLeaseName(leaseId);
    await this.removeFrom(leaseId, stageTimeoutMs, await realPath(parent), undefined);
  }

  /** Sweep only this id's stage residue and publish marker; never a tree. */
  async sweepStage(leaseId: string, stageTimeoutMs: number): Promise<void> {
    const position = await this.place(leaseId);
    // A lease the layout cannot place has no stage of its own: under a slot layout
    // its binding is already gone, and the slot's next binding starts from an
    // empty stage.
    await this.removeFrom(leaseId, stageTimeoutMs, position?.parent, undefined);
  }

  /**
   * Sweep every slot this id can have occupied, for retention proof only; never a tree.
   * Ordinary reclamation must not depend on unrelated slots being available.
   */
  async sweepEveryStage(leaseId: string, stageTimeoutMs: number): Promise<void> {
    safeLeaseName(leaseId);
    await this.sweepStages(leaseId, stageTimeoutMs);
  }

  async remove(leaseId: string, stageTimeoutMs: number): Promise<void> {
    const position = await this.place(leaseId);
    // A lease without a tree has nothing to sweep or remove. Removal retries after the
    // tree is gone and the binding forgotten must succeed, not fail forever on the
    // lost binding.
    await this.removeFrom(leaseId, stageTimeoutMs, position?.parent, position);
  }

  /** Same-device rename to the new lease name; never copies. Fails on an existing target. */
  async adopt(donorId: string, newLeaseId: string): Promise<string> {
    safeLeaseName(donorId);
    safeLeaseName(newLeaseId);
    const parent = await realPath(this.workspaceRoot);
    await this.move("Podman workspace adoption", "adopt-tree", parent, donorId, newLeaseId);
    return join(this.workspaceRoot, newLeaseId);
  }

  /**
   * The adopting acquire's one launch on a plain layout: the helper checks the donor's publish
   * marker, walks it, and renames it to the new lease name only when its own walk holds no
   * taint, sweeping the donor's stage key once the rename lands. `input` carries the donor's
   * managed views. The outcome is the move runner's, with the walk on stdout.
   */
  async revalidateAdopt(
    donorId: string,
    newLeaseId: string,
    input: Uint8Array,
    timeoutMs: number,
  ): Promise<MoveExit> {
    safeLeaseName(donorId);
    safeLeaseName(newLeaseId);
    const parent = await realPath(this.workspaceRoot);
    return await this.runMove({
      ...this.command(
        helperArguments(this.launcher, "revalidate-adopt", parent, donorId, donorId, newLeaseId),
      ),
      stdin: input,
      timeoutMs,
      outputMaxBytes: inspectionOutputMaxBytes,
    });
  }

  /**
   * Same-device rename into the reserved `.quarantine`; never copies. The tree is
   * walked wherever the layout places it, but the quarantined leaf takes the lease
   * id under the workspace root's reserved quarantine, so quarantine measurement
   * and removal resolve it from the lease id alone, for as long as the tree keeps
   * charging its slot's project.
   */
  async quarantine(leaseId: string): Promise<void> {
    const position: WorkspaceTreePosition = (await this.place(leaseId)) ?? {
      parent: await realPath(this.workspaceRoot),
      tree: leaseId,
    };
    const root = await realPath(this.workspaceRoot);
    // A plain lease is already the leaf name under the root, which keeps the
    // one-name quarantine protocol. A slot tree shares the pool's tree name across
    // every slot, so its quarantine is named by the lease id at the root.
    const slotShaped = position.parent !== root || position.tree !== leaseId;
    await this.settled(
      position.slot,
      this.move(
        "Podman workspace quarantine",
        "quarantine-tree",
        position.parent,
        leaseId,
        slotShaped ? leaseId : undefined,
        slotShaped ? { treeName: position.tree, targetParent: root } : { treeName: position.tree },
      ),
    );
  }

  /**
   * Run one helper whose end must be known: a move, or the removal of a tree
   * or of a slot's stage. Only a confirmed end (the helper exited, or it was stopped and its
   * whole process group observed gone) is a settled failure the caller may
   * measure after; otherwise the change may still land and the outcome is
   * unsettled.
   */
  private async move(
    operation: string,
    action: "adopt-tree" | "quarantine-tree" | "remove-tree",
    parent: string,
    leaseId: string,
    targetId?: string,
    placement: {
      readonly treeName?: string;
      readonly targetParent?: string;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<void> {
    const outcome = await this.runMove({
      ...this.command(
        helperArguments(
          this.launcher,
          action,
          parent,
          leaseId,
          placement.treeName,
          targetId,
          placement.targetParent,
        ),
      ),
      timeoutMs: placement.timeoutMs ?? this.treeTimeoutMs,
      outputMaxBytes: 4096,
    });
    if (outcome.kind === "unconfirmed")
      throw new WorkspaceMoveUnsettled(`${operation} helper exit could not be confirmed`);
    if (outcome.kind === "stopped")
      throw new Error(`${operation} did not finish; its helper was stopped`);
    if (outcome.code !== 0 || outcome.outputLimitReached) {
      const detail = text(outcome.stderr).slice(0, 4096).trim();
      throw new Error(
        `${operation} failed with exit code ${String(outcome.code)}${detail === "" ? "" : `: ${detail}`}`,
      );
    }
  }

  async measureQuarantined(leaseId: string): Promise<WorkspaceTreeUsage | undefined> {
    safeLeaseName(leaseId);
    const parent = await this.quarantineParent();
    if (parent === undefined) return undefined;
    return await this.measureAt({ parent, tree: leaseId }, leaseId);
  }

  async removeQuarantined(leaseId: string, stageTimeoutMs: number): Promise<void> {
    safeLeaseName(leaseId);
    const parent = await this.quarantineParent();
    // The sweep and marker clear resolve at the workspace root: a quarantined
    // lease's stage residue never moved with its tree. Only an existing
    // `.quarantine` proves a tree to remove.
    await this.removeFrom(
      leaseId,
      stageTimeoutMs,
      await realPath(this.workspaceRoot),
      parent === undefined ? undefined : { parent, tree: leaseId },
    );
  }
}
