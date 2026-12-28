import { WorkspaceMoveUnsettled } from "@cell/executor";

import type { CommandRequest } from "./process.js";
import type { MoveExit, MoveRunner } from "./workspace-move-process.js";

import { text } from "./validation.js";

export type RemovalResult =
  { readonly removed: true } | { readonly removed: false; readonly error: Error };

export interface DiscardCommands {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly runMove: MoveRunner;
}

function discardFailure(end: MoveExit): Error | undefined {
  if (end.kind === "unconfirmed")
    return new WorkspaceMoveUnsettled(
      "Podman workspace discard helper exit could not be confirmed",
    );
  if (end.kind === "stopped")
    return new Error("Podman workspace discard did not finish; its helper was stopped");
  if (end.code === 0) return undefined;
  const detail = text(end.stderr).slice(0, 4096).trim();
  return new Error(
    `Podman workspace discard failed with exit code ${String(end.code)}${detail === "" ? "" : `: ${detail}`}`,
  );
}

/**
 * Removes the workspace of a probe or of a failed direct creation. The error is
 * WorkspaceMoveUnsettled when the helper may still run, and the caller must then keep the path from
 * being used again.
 */
export async function discardWorkspaceTree(
  { base, runMove }: DiscardCommands,
  path: string,
): Promise<RemovalResult> {
  const error = discardFailure(
    await runMove({
      ...base(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", path]),
      timeoutMs: 10_000,
      outputMaxBytes: 4096,
    }),
  );
  if (error === undefined) return { removed: true };
  console.error(error.message);
  return { removed: false, error };
}
