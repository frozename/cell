import type { SandboxKind } from "@cell/contract";

import type { ExecRoot, InvocationLeaf, UnitCgroup } from "./invocation-cgroup.js";
import type { LeafTimer } from "./leaf-timings.js";

export interface InvocationPlacement {
  readonly leafName: string;
  readonly cancellation: AbortController;
  finished?: Promise<void>;
  /**
   * Whether the caller had aborted when `finished` rejected, read as it rejects. Discovery and an
   * unstarted write stop on the abort, so a failure after it is the abort's; a failure before it is
   * the placement's own, whatever the caller does later.
   */
  failedAfterAbort?: boolean;
  leaf?: InvocationLeaf;
  /**
   * The unit cgroup the placement wrote to. It outlasts the leaf: a delegated unit keeps its home
   * cgroup and its memory controller after its leaves are gone, and the reap clears those too.
   */
  unit?: UnitCgroup;
  /** The exec root the placement moved into the leaf. */
  root?: ExecRoot;
  verified: boolean;
  /** The leaf's CPU counter, read once before the leaf can be removed. */
  cpuUsec?: number;
  /** The leaf's memory peak, read once before the leaf can be removed. */
  peakBytes?: number;
  reclaiming?: Promise<void>;
  /** Present only while leaf timing is opted into; it never changes what a placement does. */
  readonly timer?: LeafTimer | undefined;
}

export interface InvocationState {
  readonly generation: symbol;
  readonly kind: SandboxKind;
  readonly placement?: InvocationPlacement;
  clientExit?: Promise<number>;
  client?: AbortController;
  wasLaunched: boolean;
  cleaned?: boolean;
  collected?: boolean;
  state: "pending" | "launched" | "exited" | "cancelled";
}

// Keep launched IDs reserved until release rather than evicting identity records.
export const MAX_LEASE_INVOCATIONS = 4_096;

export function completedInvocations(
  entries: Iterable<[string, InvocationState]>,
): Map<string, InvocationState> {
  const completed = new Map<string, InvocationState>();
  for (const [id, invocation] of entries) {
    if (!invocation.wasLaunched) continue;
    const { generation, kind } = invocation;
    completed.set(id, { generation, kind, wasLaunched: true, state: "exited", cleaned: true });
  }
  return completed;
}

export function cancelPending(
  entries: Map<string, InvocationState> | undefined,
  execId: string,
  invocation: InvocationState,
): void {
  if (invocation.state !== "pending") return;
  invocation.state = "cancelled";
  if (entries?.get(execId) === invocation) entries.delete(execId);
}
