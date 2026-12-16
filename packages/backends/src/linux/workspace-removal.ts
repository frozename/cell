import type { WorkspaceTreeUsage } from "@cell/executor";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { podmanFailure } from "./process.js";
import { realPath, safeLeaseName, text } from "./validation.js";
import { helperArguments, workspaceMarkerAction } from "./workspace-helper-process.js";
import { absentTreeExit } from "./workspace-tree.js";

/** Where a lease's tree lives: the parent directory and the walked directory name. */
export interface WorkspaceTreePosition {
  readonly parent: string;
  readonly tree: string;
}

export class WorkspaceRemoval {
  private readonly workspaceRoot: string;
  private readonly launcher: HelperLauncher;
  private readonly command: (argv: readonly string[]) => CommandRequest;
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly treeTimeoutMs: number;
  private readonly position: (
    leaseId: string,
  ) => Promise<WorkspaceTreePosition | undefined> | WorkspaceTreePosition | undefined;

  constructor(
    workspaceRoot: string,
    launcher: HelperLauncher,
    command: (argv: readonly string[]) => CommandRequest,
    run: (request: CommandRequest) => Promise<CommandResult>,
    treeTimeoutMs = 300_000,
    position?: (
      leaseId: string,
    ) => Promise<WorkspaceTreePosition | undefined> | WorkspaceTreePosition | undefined,
  ) {
    if (!Number.isSafeInteger(treeTimeoutMs) || treeTimeoutMs <= 0)
      throw new Error("workspace GC deadline must be a positive integer");
    this.workspaceRoot = workspaceRoot;
    this.launcher = launcher;
    this.command = command;
    this.run = run;
    this.treeTimeoutMs = treeTimeoutMs;
    this.position =
      position ??
      ((leaseId: string): WorkspaceTreePosition => ({ parent: this.workspaceRoot, tree: leaseId }));
  }

  /** The lease's tree position, or undefined when the lease has no tree at all. */
  private async place(leaseId: string): Promise<WorkspaceTreePosition | undefined> {
    safeLeaseName(leaseId);
    const position = await this.position(leaseId);
    if (position === undefined) return undefined;
    const { parent, tree } = position;
    return { parent: await realPath(parent), tree };
  }

  private async treeCommand(
    action: "measure-tree" | "remove-tree" | "sweep",
    position: WorkspaceTreePosition,
    leaseId: string,
    timeoutMs: number,
  ): Promise<CommandResult> {
    const treeName = action === "sweep" ? undefined : position.tree;
    return await this.run({
      ...this.command(helperArguments(this.launcher, action, position.parent, leaseId, treeName)),
      timeoutMs,
      outputMaxBytes: 4096,
    });
  }

  async measure(leaseId: string): Promise<WorkspaceTreeUsage | undefined> {
    const position = await this.place(leaseId);
    // A lease without a tree reports absent, the same as a tree the walk never finds.
    if (position === undefined) return undefined;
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

  async remove(leaseId: string, stageTimeoutMs: number): Promise<void> {
    const position = await this.place(leaseId);
    // A lease without a tree has nothing to sweep or remove. Removal retries after the tree
    // is gone and the binding forgotten must succeed, not fail forever on the lost binding.
    if (position === undefined) return;
    const swept = await this.treeCommand("sweep", position, leaseId, stageTimeoutMs);
    if (swept.code !== 0 || swept.timedOut || swept.outputLimitReached)
      throw podmanFailure("Podman workspace stage removal", swept);
    await workspaceMarkerAction(
      this.launcher,
      "clear",
      position.parent,
      leaseId,
      this.command,
      this.run,
      stageTimeoutMs,
    );
    const result = await this.treeCommand("remove-tree", position, leaseId, this.treeTimeoutMs);
    if (result.code !== 0 || result.timedOut || result.outputLimitReached)
      throw podmanFailure("Podman workspace removal", result);
  }
}
