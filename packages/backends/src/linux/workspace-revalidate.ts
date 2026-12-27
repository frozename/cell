import type {
  RevalidationRow,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
  WorkspaceUnprovenReason,
} from "@cell/executor";

import { revalidateWorkspaceTree, SyncReject, WorkPacer } from "@cell/executor";
import { join } from "node:path";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { realPath, safeLeaseName } from "./validation.js";
import { revalidateArguments } from "./workspace-helper-process.js";
import { entry, parseInspectionRows } from "./workspace-inspect-process.js";
import { batchExit, inspectionOutputMaxBytes } from "./workspace-protocol.js";
import { protectedComponent } from "./workspace-source.js";

type ProtectedNode = Extract<RevalidationRow, { type: "protected" }>["node"];

function hasLoneSurrogate(value: string): boolean {
  for (const ch of value) {
    const point = ch.codePointAt(0);
    if (point !== undefined && point >= 0xd800 && point <= 0xdfff) return true;
  }
  return false;
}

// Protected and hardlink rows name managed components (".git", "node_modules"), so
// the manifest-level unmanagedSourcePath check cannot apply; the component shape does.
function revalidationPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    !path.includes("\0") &&
    !hasLoneSurrogate(path) &&
    !path.includes("\\") &&
    path
      .split("/")
      .every((component) => component !== "" && component !== "." && component !== "..")
  );
}

function isProtectedNode(value: unknown): value is ProtectedNode {
  return value === "directory" || value === "file" || value === "symlink" || value === "other";
}

// The revalidate action adds protected and hardlink rows on top of the sync row shapes.
// Ordinary rows still go through the same strict parser the sync inspector uses.
export function revalidationRow(value: unknown): RevalidationRow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SyncReject();
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row).sort().join(",");
  if (row["type"] === "hardlink") {
    if (keys !== "path,type" || !revalidationPath(row["path"])) throw new SyncReject();
    return { path: row["path"], type: "hardlink" };
  }
  if (row["type"] === "protected") {
    const { node, empty } = row;
    if (
      keys !== "empty,node,path,type" ||
      !revalidationPath(row["path"]) ||
      !isProtectedNode(node) ||
      typeof empty !== "boolean"
    )
      throw new SyncReject();
    return { path: row["path"], type: "protected", node, empty };
  }
  return entry(value);
}

/** Paces work that has to reach its verdict. */
export function unendingPacer(): WorkPacer {
  return new WorkPacer(() => undefined);
}

function unproven(reason: WorkspaceUnprovenReason): WorkspaceRevalidation {
  return { verdict: "unproven", reason };
}

/**
 * The verdict over a revalidation walk's output. The revalidate-adopt helper runs it over its
 * own rows with an empty manifest, which decides only whether the tree is suspect; the node
 * runs it over the same rows with the stored manifest for the verdict it binds. The event loop is
 * yielded during the work. Nothing ends it early: the caller holds the donor until the verdict.
 */
export async function revalidationVerdict(
  output: Uint8Array,
  manifest: unknown,
  managedViews: readonly string[],
): Promise<WorkspaceRevalidation> {
  const pacer = unendingPacer();
  let rows: RevalidationRow[];
  try {
    rows = await parseInspectionRows(output, revalidationRow, pacer);
  } catch {
    return unproven("inspector-failed");
  }
  return await revalidateWorkspaceTree(rows, manifest, managedViews, protectedComponent, pacer);
}

/**
 * Backend-level revalidation: launches the no-follow helper, which checks the lease's publish
 * marker before it walks, and folds failures into verdicts.
 */
export class WorkspaceRevalidator {
  private readonly launcher: HelperLauncher;
  private readonly command: (argv: readonly string[]) => CommandRequest;
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly timeoutMs: number;
  private readonly markerParent: (leaseId: string) => Promise<string | undefined>;
  private readonly workspaceOf: (leaseId: string) => Promise<string>;

  constructor(
    workspaceRoot: string,
    launcher: HelperLauncher,
    command: (argv: readonly string[]) => CommandRequest,
    run: (request: CommandRequest) => Promise<CommandResult>,
    /** The directory whose stage holds the lease's publish marker; undefined for no tree position. */
    markerParent: (leaseId: string) => Promise<string | undefined>,
    timeoutMs = 30_000,
    workspaceOf?: (leaseId: string) => Promise<string>,
  ) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      throw new Error("workspace revalidation deadline must be a positive integer");
    this.launcher = launcher;
    this.command = command;
    this.run = run;
    this.markerParent = markerParent;
    this.timeoutMs = timeoutMs;
    this.workspaceOf =
      workspaceOf ??
      (async (leaseId: string): Promise<string> => join(await realPath(workspaceRoot), leaseId));
  }

  private async inspect(
    leaseId: string,
    markerParent: string | undefined,
  ): Promise<CommandResult | undefined> {
    try {
      const workspace = await this.workspaceOf(leaseId);
      return await this.run({
        ...this.command(revalidateArguments(this.launcher, workspace, leaseId, markerParent)),
        timeoutMs: this.timeoutMs,
        outputMaxBytes: inspectionOutputMaxBytes,
      });
    } catch {
      return undefined;
    }
  }

  async revalidate(request: WorkspaceRevalidationRequest): Promise<WorkspaceRevalidation> {
    try {
      safeLeaseName(request.leaseId);
    } catch {
      return unproven("inspector-failed");
    }
    let markerParent: string | undefined;
    try {
      markerParent = await this.markerParent(request.leaseId);
    } catch {
      return unproven("publish-pending");
    }
    // One launch checks the publish marker and, only when none is pending, walks the tree.
    const result = await this.inspect(request.leaseId, markerParent);
    if (result === undefined) return unproven("inspector-failed");
    if (result.timedOut) return unproven("inspector-timeout");
    if (result.code === batchExit.pending) return unproven("publish-pending");
    if (result.outputLimitReached || result.code === batchExit.quota)
      return unproven("budget-exceeded");
    if (result.code !== 0) return unproven("inspector-failed");
    return await revalidationVerdict(result.stdout, request.manifest, request.managedViews);
  }
}
