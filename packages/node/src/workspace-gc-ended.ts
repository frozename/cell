import type { Collection } from "./workspace-gc-shared.js";

import { askNextPage } from "./workspace-gc-pass.js";

/**
 * Frees what a backend reserved for leases that ended before they came to own a workspace. No tree
 * is removed, so the reply counts nothing. A lease proven to hold nothing gets its receipt and is
 * not asked for again. Any other one is asked for again by a later pass, once the passes in between
 * have reached the leases behind it. A backend without the method reserves nothing apart from the
 * workspace directory, so its leases are passed over.
 */
export async function collectUnused(input: Collection): Promise<void> {
  const { store, scope, onDiagnostic } = input;
  await askNextPage(input, "unused", (backend, id) => {
    const reclaim = backend?.reclaimUnusedWorkspace?.bind(backend);
    if (reclaim === undefined) return undefined;
    return async (): Promise<void> => {
      // Whether the backend proved that the lease holds nothing, whatever it held before.
      const proven = await reclaim(id).then(
        (place) => place === "freed" || place === "nothing-reserved",
        () => {
          onDiagnostic?.({ kind: "removal-failed", leaseId: id });
          return false;
        },
      );
      if (proven) store.markUnusedAbsent(id, scope);
    };
  });
}

/** Records which ended leases have left no artifact behind, for lifecycle retention to read. */
export async function collectReclaimProofs(input: Collection): Promise<void> {
  if (!input.reclaimProofs) return;
  const { store, scope, onDiagnostic } = input;
  await askNextPage(input, "unproven", (backend, id) => {
    const prove = backend?.proveWorkspaceReclaim?.bind(backend);
    if (prove === undefined) return undefined;
    return async (): Promise<void> => {
      try {
        await prove(id);
      } catch {
        onDiagnostic?.({ kind: "removal-failed", leaseId: id });
        return;
      }
      store.recordReclaimProof(id, scope);
    };
  });
}
