import { setImmediate } from "node:timers/promises";

import type { Collection, GcBackend } from "./workspace-gc-shared.js";

import { type AskedSet, LEASES_PER_PASS } from "./workspace-gc-store.js";

/** Asks the backend about one lease; undefined when the backend has no way to answer. */
type Question = (backend: GcBackend | undefined, id: string) => (() => Promise<void>) | undefined;

/**
 * Asks about the next page of a set of ended leases, one at a time. A pass goes on where the last
 * one of its client scope ended, so leases that stay in the set keep no other from its turn. One
 * whose backend cannot answer is passed over.
 */
export async function askNextPage(
  { store, scope, signal, resolveBackend }: Collection,
  set: AskedSet,
  question: Question,
): Promise<void> {
  const page = store.page(set, scope);
  for (const candidate of page) {
    const ask = question(resolveBackend(candidate.lease), candidate.id);
    if (ask !== undefined) {
      // An answer may take no I/O, and nothing could raise the signal without this.
      await setImmediate();
      if (signal.aborted) return;
      await ask();
    }
    store.asked(set, scope, candidate);
  }
  if (page.length < LEASES_PER_PASS) store.asked(set, scope, undefined);
}
