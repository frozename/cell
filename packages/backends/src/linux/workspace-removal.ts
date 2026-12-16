import { WorkspaceMoveUnsettled, type WorkspaceTreeUsage } from "@cell/executor";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { confinedIO } from "./dependency-cache.js";
import { podmanFailure } from "./process.js";
import { realPath, safeLeaseName, text } from "./validation.js";
import { helperArguments, workspaceMarkerAction } from "./workspace-helper-process.js";
import { commandMoveRunner, type MoveRunner } from "./workspace-move-process.js";
import { absentTreeExit } from "./workspace-tree.js";

type TreeAction = "measure-tree" | "remove-tree" | "sweep" | "adopt-tree" | "quarantine-tree";

export class WorkspaceRemoval {
  private readonly workspaceRoot: string;
  private readonly launcher: HelperLauncher;
  private readonly command: (argv: readonly string[]) => CommandRequest;
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly treeTimeoutMs: number;
  private readonly runMove: MoveRunner;

  /**
   * `runMove` runs the rename helpers; without one they go through `run`,
   * which cannot prove a timed-out helper's process group is gone.
   */
  constructor(
    workspaceRoot: string,
    launcher: HelperLauncher,
    command: (argv: readonly string[]) => CommandRequest,
    run: (request: CommandRequest) => Promise<CommandResult>,
    treeTimeoutMs = 300_000,
    runMove: MoveRunner = commandMoveRunner(run),
  ) {
    if (!Number.isSafeInteger(treeTimeoutMs) || treeTimeoutMs <= 0)
      throw new Error("workspace GC deadline must be a positive integer");
    this.workspaceRoot = workspaceRoot;
    this.launcher = launcher;
    this.command = command;
    this.run = run;
    this.treeTimeoutMs = treeTimeoutMs;
    this.runMove = runMove;
  }

  private async parent(leaseId: string): Promise<string> {
    safeLeaseName(leaseId);
    return await realPath(this.workspaceRoot);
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

  private async treeCommand(
    action: TreeAction,
    parent: string,
    leaseId: string,
    timeoutMs: number,
    targetId?: string,
  ): Promise<CommandResult> {
    return await this.run({
      ...this.command(helperArguments(this.launcher, action, parent, leaseId, targetId)),
      timeoutMs,
      outputMaxBytes: 4096,
    });
  }

  private async measureIn(
    parent: string,
    leaseId: string,
  ): Promise<WorkspaceTreeUsage | undefined> {
    const result = await this.treeCommand("measure-tree", parent, leaseId, this.treeTimeoutMs);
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

  /** Sweep stage residue and clear the publish marker before removing the tree. */
  private async removeFrom(
    leaseId: string,
    stageTimeoutMs: number,
    treeParent: string | undefined,
  ): Promise<void> {
    const root = await realPath(this.workspaceRoot);
    const swept = await this.treeCommand("sweep", root, leaseId, stageTimeoutMs);
    if (swept.code !== 0 || swept.timedOut || swept.outputLimitReached)
      throw podmanFailure("Podman workspace stage removal", swept);
    await workspaceMarkerAction(
      this.launcher,
      "clear",
      root,
      leaseId,
      this.command,
      this.run,
      stageTimeoutMs,
    );
    if (treeParent === undefined) return;
    const result = await this.treeCommand("remove-tree", treeParent, leaseId, this.treeTimeoutMs);
    if (result.code !== 0 || result.timedOut || result.outputLimitReached)
      throw podmanFailure("Podman workspace removal", result);
  }

  async measure(leaseId: string): Promise<WorkspaceTreeUsage | undefined> {
    return await this.measureIn(await this.parent(leaseId), leaseId);
  }

  /** Sweep only this id's stage residue and publish marker; never a tree. */
  async sweepStage(leaseId: string, stageTimeoutMs: number): Promise<void> {
    safeLeaseName(leaseId);
    await this.removeFrom(leaseId, stageTimeoutMs, undefined);
  }

  async remove(leaseId: string, stageTimeoutMs: number): Promise<void> {
    await this.removeFrom(leaseId, stageTimeoutMs, await this.parent(leaseId));
  }

  /** Same-device rename to the new lease name; never copies. Fails on an existing target. */
  async adopt(donorId: string, newLeaseId: string): Promise<string> {
    safeLeaseName(donorId);
    safeLeaseName(newLeaseId);
    const parent = await realPath(this.workspaceRoot);
    await this.move("Podman workspace adoption", "adopt-tree", parent, donorId, newLeaseId);
    return join(this.workspaceRoot, newLeaseId);
  }

  /** Same-device rename into the reserved `.quarantine` sibling; never copies. */
  async quarantine(leaseId: string): Promise<void> {
    const parent = await this.parent(leaseId);
    await this.move("Podman workspace quarantine", "quarantine-tree", parent, leaseId);
  }

  /**
   * Run one move helper. Only a confirmed end (the helper exited, or it was
   * stopped and its whole process group observed gone) is a settled failure
   * the caller may measure after; otherwise the rename may still land and the
   * outcome is unsettled.
   */
  private async move(
    operation: string,
    action: "adopt-tree" | "quarantine-tree",
    parent: string,
    leaseId: string,
    targetId?: string,
  ): Promise<void> {
    const outcome = await this.runMove({
      ...this.command(helperArguments(this.launcher, action, parent, leaseId, targetId)),
      timeoutMs: this.treeTimeoutMs,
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
    return await this.measureIn(parent, leaseId);
  }

  async removeQuarantined(leaseId: string, stageTimeoutMs: number): Promise<void> {
    safeLeaseName(leaseId);
    await this.removeFrom(leaseId, stageTimeoutMs, await this.quarantineParent());
  }
}
