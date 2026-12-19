import type { IsolationBackend } from "@cell/executor";

import type { StoredLease } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { NodeServiceDependencies } from "./types.js";

import { resolveLeaseBackend } from "./runtime-registry.js";

function inventoryBackends(
  deps: NodeServiceDependencies,
  orphans: readonly StoredLease[],
): ReadonlySet<IsolationBackend | undefined> {
  const backends = new Set(orphans.map((lease) => resolveLeaseBackend(deps, lease)));
  for (const item of deps.admission.catalogue().classes) {
    for (const flavour of item.flavours) {
      const backend = deps.resolveBackend(flavour, item.id);
      if (backend !== undefined) backends.add(backend);
    }
  }
  return backends;
}

async function liveLeaseIds(
  deps: NodeServiceDependencies,
  orphans: readonly StoredLease[],
): Promise<ReadonlySet<string> | undefined> {
  if (deps.liveLeaseIds !== undefined) return deps.liveLeaseIds();
  const listings = await Promise.all(
    [...inventoryBackends(deps, orphans)].map(
      async (backend) => await backend?.listLiveLeaseIds?.(),
    ),
  );
  const live = new Set<string>();
  for (const listing of listings) {
    if (listing === undefined || listing === "unsupported") return undefined;
    for (const id of listing) live.add(id);
  }
  return live;
}

export function unitInventory(
  deps: NodeServiceDependencies,
  store: LeaseStore,
  now: () => number,
  createSettleS: number,
): {
  unconfirmed: ReadonlySet<string>;
  reconcile(startup?: boolean): Promise<boolean>;
} {
  // Capture before async discovery so a lease created by this process never becomes an orphan.
  const orphans = new Map(store.unconfirmedUnits().map((lease) => [lease.id, lease]));
  const unconfirmed = new Set(orphans.keys());

  function settling(lease: StoredLease): boolean {
    // Binding exec verbs is the persisted proof that createLease returned. Before the same
    // grace deadline that retires an unbound grant, an inventory that cannot see the unit may
    // merely have raced a Podman create orphaned by the previous daemon.
    return lease.grant?.execVerbs === undefined && lease.createdAtS + createSettleS > now();
  }

  async function reconcile(startup = false): Promise<boolean> {
    if (orphans.size === 0 && (!startup || deps.liveLeaseIds === undefined)) return false;
    let live: ReadonlySet<string> | undefined;
    try {
      live = await liveLeaseIds(deps, [...orphans.values()]);
    } catch (error) {
      // Backend inventory can recover on a later sweep. Preserve reservations meanwhile.
      if (startup && deps.liveLeaseIds === undefined) return false;
      throw error;
    }
    if (live === undefined) return false;
    const missing = [...orphans.values()]
      .filter((lease) => !live.has(lease.id) && !settling(lease))
      .map(({ id }) => id);
    store.recordStoppedUnits(missing.map((id) => ({ id, cleaned: true })));
    for (const id of missing) {
      orphans.delete(id);
      unconfirmed.delete(id);
    }
    return missing.length > 0;
  }

  let pending: Promise<boolean> | undefined;
  return {
    unconfirmed,
    reconcile: (startup) =>
      (pending ??= reconcile(startup).finally(() => {
        pending = undefined;
      })),
  };
}
