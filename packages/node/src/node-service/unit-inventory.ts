import type { IsolationBackend } from "@cell/executor";

import type { StoredLease } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { NodeServiceDependencies } from "./types.js";

import { resolveLeaseBackend } from "./runtime-registry.js";

type Evidence =
  | { readonly complete: true; readonly live: ReadonlySet<string> }
  | { readonly complete: false; readonly error?: unknown };

function inventoryOwners(
  deps: NodeServiceDependencies,
  orphans: readonly StoredLease[],
): ReadonlyMap<string, IsolationBackend> {
  const owners = new Map<string, IsolationBackend>();
  for (const lease of orphans) {
    const backend = resolveLeaseBackend(deps, lease);
    if (backend !== undefined) owners.set(lease.id, backend);
  }
  return owners;
}

async function bounded<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  // The loser of the race can settle after the timeout. Handle it here so a late inventory
  // rejection is not an unhandled rejection long after reconciliation has failed closed.
  void work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function discoverBackend(backend: IsolationBackend, startup: boolean): Promise<Evidence> {
  if (backend.listLiveLeaseIds === undefined) return { complete: false };
  if (startup) await backend.reclaimOrphanedUnits?.();
  const listing = await backend.listLiveLeaseIds();
  if (listing === "unsupported") return { complete: false };
  return { complete: true, live: listing };
}

async function backendEvidence(
  backend: IsolationBackend,
  timeoutMs: number,
  startup: boolean,
): Promise<Evidence> {
  try {
    return (await bounded(discoverBackend(backend, startup), timeoutMs)) ?? { complete: false };
  } catch (error) {
    return { complete: false, error };
  }
}

async function backendInventories(
  deps: NodeServiceDependencies,
  orphans: readonly StoredLease[],
  timeoutMs: number,
  startup: boolean,
): Promise<ReadonlyMap<string, Evidence>> {
  const owners = inventoryOwners(deps, orphans);
  const backends = [...new Set(owners.values())];
  const entries = await Promise.all(
    backends.map(
      async (backend) => [backend, await backendEvidence(backend, timeoutMs, startup)] as const,
    ),
  );
  const inventories = new Map(entries);
  return new Map(
    orphans.map((lease) => {
      const backend = owners.get(lease.id);
      const evidence =
        backend === undefined ? undefined : (inventories.get(backend) ?? { complete: false });
      return [lease.id, evidence ?? { complete: false }] as const;
    }),
  );
}

function overrideEvidence(deps: NodeServiceDependencies): Evidence {
  const lister = deps.liveLeaseIds;
  if (lister === undefined) return { complete: false };
  try {
    return { complete: true, live: lister() };
  } catch (error) {
    return { complete: false, error };
  }
}

export function unitInventory(
  deps: NodeServiceDependencies,
  store: LeaseStore,
  now: () => number,
  createSettleS: number,
  inventoryTimeoutMs: number,
): {
  unconfirmed: ReadonlySet<string>;
  reconcile(startup?: boolean): Promise<boolean>;
} {
  // Capture before async discovery so a lease created by this process never becomes an orphan.
  const orphans = new Map(store.unconfirmedUnits().map((lease) => [lease.id, lease]));
  const unconfirmed = new Set(orphans.keys());

  function settling(lease: StoredLease, observedAtS: number): boolean {
    // Binding exec verbs proves the first createLease returned. A replacement instead writes
    // unitReplacementAtS before detaching the old unit. Until either window expires, an empty
    // inventory may merely have raced a Podman create orphaned by the previous daemon.
    return (
      (lease.grant?.execVerbs === undefined && lease.createdAtS + createSettleS > observedAtS) ||
      (lease.unitReplacementAtS !== null && lease.unitReplacementAtS + createSettleS > observedAtS)
    );
  }

  function stopMissing(missing: readonly string[]): boolean {
    store.recordStoppedUnits(missing.map((id) => ({ id, cleaned: true })));
    for (const id of missing) {
      orphans.delete(id);
      unconfirmed.delete(id);
    }
    return missing.length > 0;
  }

  function missingFromEvidence(evidence: Evidence, observedAtS: number): readonly string[] {
    if (!evidence.complete) return [];
    return [...orphans.values()]
      .filter((lease) => !evidence.live.has(lease.id) && !settling(lease, observedAtS))
      .map(({ id }) => id);
  }

  async function reconcileBackends(observedAtS: number, startup: boolean): Promise<boolean> {
    const inventories = await backendInventories(
      deps,
      [...orphans.values()],
      inventoryTimeoutMs,
      startup,
    );
    const missing: string[] = [];
    let failure: unknown;
    let failed = false;
    for (const lease of orphans.values()) {
      const evidence = inventories.get(lease.id) ?? { complete: false };
      if (!evidence.complete) {
        if (!failed && "error" in evidence) {
          failure = evidence.error;
          failed = true;
        }
        continue;
      }
      if (!evidence.live.has(lease.id) && !settling(lease, observedAtS)) missing.push(lease.id);
    }
    const changed = stopMissing(missing);
    if (failed && !startup) throw failure;
    return changed;
  }

  async function reconcile(startup = false): Promise<boolean> {
    if (orphans.size === 0 && (!startup || deps.liveLeaseIds === undefined)) return false;
    // The inventory observes Podman when discovery starts, not when a slow listing returns.
    const observedAtS = now();
    if (deps.liveLeaseIds !== undefined) {
      const evidence = overrideEvidence(deps);
      if (!evidence.complete) {
        if ("error" in evidence) throw evidence.error;
        return false;
      }
      return stopMissing(missingFromEvidence(evidence, observedAtS));
    }
    return await reconcileBackends(observedAtS, startup);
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
