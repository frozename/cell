import { setImmediate } from "node:timers/promises";

import type { Collection, GcBackend } from "./workspace-gc-shared.js";

import { UNUSED_PER_PASS } from "./workspace-gc-store.js";

/** Whether the backend proved that the lease holds nothing, whatever it held before. */
async function proven(input: Collection, backend: GcBackend, id: string): Promise<boolean> {
  try {
    const place = await backend.reclaimUnusedWorkspace?.(id);
    return place === "freed" || place === "nothing-reserved";
  } catch {
    input.onDiagnostic?.({ kind: "removal-failed", leaseId: id });
    return false;
  }
}

/**
 * Frees what a backend reserved for leases that ended before they came to own a workspace. No tree
 * is removed, so the reply counts nothing. A lease proven to hold nothing gets its receipt and is
 * not asked for again. Any other one is asked for again by a later pass, once the passes in between
 * have reached the leases behind it. A backend without the method reserves nothing apart from the
 * workspace directory, so its leases are passed over.
 */
export async function collectUnused(input: Collection): Promise<void> {
  const { store, scope, signal } = input;
  const page = store.unusedPage(scope);
  for (const candidate of page) {
    const backend = input.resolveBackend(candidate.lease);
    if (backend?.reclaimUnusedWorkspace !== undefined) {
      // An answer may take no I/O, and nothing could raise the signal without this.
      await setImmediate();
      if (signal.aborted) return;
      if (await proven(input, backend, candidate.id)) store.markUnusedAbsent(candidate.id, scope);
    }
    store.unusedAsked(scope, candidate);
  }
  if (page.length < UNUSED_PER_PASS) store.unusedAsked(scope, undefined);
}
