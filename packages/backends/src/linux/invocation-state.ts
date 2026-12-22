import type { SandboxKind } from "@cell/contract";

import type { InvocationLeaf } from "./invocation-cgroup.js";

export interface InvocationPlacement {
  readonly leafName: string;
  readonly cancellation: AbortController;
  finished?: Promise<void>;
  leaf?: InvocationLeaf;
  verified: boolean;
  reclaiming?: Promise<void>;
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
