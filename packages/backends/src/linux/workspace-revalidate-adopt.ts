import {
  parseManifest,
  type ReusableRevalidation,
  revalidateWorkspaceTree,
  type SuspectRevalidation,
  type WorkspaceAdoptionAttempt,
  WorkspaceMoveUnsettled,
  type WorkspaceRevalidation,
  type WorkspaceRevalidationRequest,
  type WorkspaceUnprovenReason,
} from "@cell/executor";
import { join } from "node:path";

import type { MoveExit } from "./workspace-move-process.js";
import type { WorkspaceRemoval } from "./workspace-removal.js";

import { encodeManagedViews } from "./workspace-inspect-input.js";
import { batchExit } from "./workspace-protocol.js";
import { revalidationVerdict, unendingPacer } from "./workspace-revalidate.js";
import { protectedComponent } from "./workspace-source.js";

/**
 * The helper exits that happen before its rename can run: the publish-marker check, a failed
 * input read or walk, and the walk's own budget. Each proves nothing moved, so it is a refusal
 * with the same reason the separate revalidation reports for it.
 */
const preMoveExits: ReadonlyMap<number, WorkspaceUnprovenReason> = new Map([
  [batchExit.pending, "publish-pending"],
  [batchExit.quota, "budget-exceeded"],
  [batchExit.reject, "inspector-failed"],
  [batchExit.unavailable, "inspector-failed"],
]);

function unproven(reason: WorkspaceUnprovenReason): SuspectRevalidation {
  return { verdict: "unproven", reason };
}

function suspect(verdict: WorkspaceRevalidation): verdict is SuspectRevalidation {
  return verdict.verdict === "tainted" || verdict.verdict === "unproven";
}

function failed(code: number, verdict?: ReusableRevalidation): WorkspaceAdoptionAttempt {
  const error = new Error(`workspace adoption failed with exit code ${String(code)}`);
  return verdict === undefined ? { kind: "failed", error } : { kind: "failed", verdict, error };
}

interface LaunchInput {
  /** The request with its stored manifest validated, so that the verdict need not do it again. */
  readonly request: WorkspaceRevalidationRequest;
  readonly bytes: Uint8Array;
}

/**
 * The input the one launch needs, or undefined when it cannot carry the request: a stored
 * manifest or view list no verdict can trust is refused whatever the walk finds, so it takes
 * the separate revalidation, which reports the taint the walk finds first and never renames.
 */
async function launchInput(
  request: WorkspaceRevalidationRequest,
): Promise<LaunchInput | undefined> {
  const pacer = unendingPacer();
  const { managedViews } = request;
  const manifest = await parseManifest(request.manifest, pacer);
  const inputs = await revalidateWorkspaceTree(
    [],
    manifest,
    managedViews,
    protectedComponent,
    pacer,
  );
  const bytes = inputs.verdict === "unproven" ? undefined : encodeManagedViews(managedViews);
  return bytes === undefined ? undefined : { request: { ...request, manifest }, bytes };
}

/** An exit that reached the walk's end: the rows on stdout are the walk the helper judged. */
async function judgedExit(
  exit: Extract<MoveExit, { kind: "exited" }>,
  request: WorkspaceRevalidationRequest,
  workspace: string,
): Promise<WorkspaceAdoptionAttempt> {
  const verdict = exit.outputLimitReached
    ? unproven("budget-exceeded")
    : await revalidationVerdict(exit.stdout, request.manifest, request.managedViews);
  // The helper refused and moved nothing; a node verdict that disagrees proves nothing either.
  if (exit.code === batchExit.refused)
    return { kind: "refused", verdict: suspect(verdict) ? verdict : unproven("inspector-failed") };
  // A rename that landed, or may have, over rows the node cannot trust is never bound: the
  // caller quarantines whatever the adopter name holds.
  if (suspect(verdict)) return failed(exit.code);
  if (exit.code === 0) return { kind: "adopted", verdict, workspaceRoot: workspace };
  return failed(exit.code, verdict);
}

async function attemptOf(
  exit: MoveExit,
  request: WorkspaceRevalidationRequest,
  workspace: string,
): Promise<WorkspaceAdoptionAttempt> {
  if (exit.kind === "unconfirmed")
    return {
      kind: "failed",
      error: new WorkspaceMoveUnsettled("workspace adoption helper exit could not be confirmed"),
    };
  if (exit.kind === "stopped")
    return {
      kind: "failed",
      error: new Error("workspace adoption did not finish; its helper was stopped"),
    };
  const refusal = preMoveExits.get(exit.code);
  if (refusal !== undefined) return { kind: "refused", verdict: unproven(refusal) };
  // Any other exit may follow the rename; only the helper's own outcomes carry a judged walk.
  if (exit.code !== 0 && exit.code !== batchExit.refused && exit.code !== batchExit.adoptFailed)
    return failed(exit.code);
  return await judgedExit(exit, request, workspace);
}

/**
 * Revalidates and adopts a plain-layout donor in one helper launch, failing closed exactly as
 * the separate revalidate and adopt-tree launches do: the rename runs only after the publish
 * marker is proven absent and the walk holds no taint, and the node binds the tree only on its
 * own clean or drift verdict over the same rows. `separately` runs the two launches for a
 * request the one launch cannot carry.
 */
export async function revalidateAndAdoptTree(
  removal: WorkspaceRemoval,
  workspaceRoot: string,
  request: WorkspaceRevalidationRequest,
  newLeaseId: string,
  timeoutMs: number,
  separately: () => Promise<WorkspaceAdoptionAttempt>,
): Promise<WorkspaceAdoptionAttempt> {
  const input = await launchInput(request);
  if (input === undefined) return await separately();
  let exit: MoveExit;
  try {
    exit = await removal.revalidateAdopt(request.leaseId, newLeaseId, input.bytes, timeoutMs);
  } catch (error) {
    // Nothing was launched, but a failure is never read as proof that nothing moved.
    return { kind: "failed", error };
  }
  return await attemptOf(exit, input.request, join(workspaceRoot, newLeaseId));
}
