import type { Collection } from "./workspace-gc-shared.js";
import type { ReclaimCandidate } from "./workspace-gc-store.js";

/** Whether the backend confirmed that the lease holds nothing. */
async function reclaimed(input: Collection, { id, lease }: ReclaimCandidate): Promise<boolean> {
  try {
    return (await input.resolveBackend(lease)?.reclaimUnusedWorkspace?.(id)) === true;
  } catch {
    input.onDiagnostic?.({ kind: "removal-failed", leaseId: id });
    return false;
  }
}

/**
 * Frees what a backend reserved for leases that ended before they came to own a workspace. No tree
 * is removed, so the reply counts nothing. A lease whose place could not be freed is asked for
 * again by the next pass.
 */
export async function collectUnused(input: Collection): Promise<void> {
  let after: ReclaimCandidate | undefined;
  while (!input.signal.aborted) {
    const candidate = input.store.nextUnused(input.scope, after);
    if (candidate === undefined) return;
    after = candidate;
    if (await reclaimed(input, candidate)) input.store.markUnusedAbsent(candidate.id, input.scope);
  }
}
