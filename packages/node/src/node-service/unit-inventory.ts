import type { IsolationBackend } from "@cell/executor";

import type { StoredLease } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { NodeServiceDependencies } from "./types.js";

import { resolveLeaseBackend } from "./runtime-registry.js";

type Evidence =
  | { readonly complete: true; readonly live: ReadonlySet<string> }
  | { readonly complete: false; readonly error?: unknown };
type Owner = { readonly backend: IsolationBackend } | { readonly error: unknown };
type Reclaim = "none" | "failed" | "succeeded";
type Discovery = {
  readonly evidence: Evidence;
  readonly reclaim: Reclaim;
};
type ReclaimProgress = { reclaim: Reclaim };
type ObserveLive = (live: ReadonlySet<string>) => void;

function reportUnresolvedBackend(
  deps: NodeServiceDependencies,
  lease: StoredLease,
  reason: "missing-admission" | "backend-unresolved",
): void {
  try {
    deps.onInventoryDiagnostic?.({
      kind: "inventory-backend-unresolved",
      leaseId: lease.id,
      reason,
    });
  } catch {
    // Inventory evidence stays fail-closed even when an operator diagnostic sink throws.
  }
}

function inventoryOwners(
  deps: NodeServiceDependencies,
  orphans: readonly StoredLease[],
): ReadonlyMap<string, Owner> {
  const owners = new Map<string, Owner>();
  for (const lease of orphans) {
    try {
      const backend = resolveLeaseBackend(deps, lease);
      if (backend !== undefined) {
        owners.set(lease.id, { backend });
      } else {
        reportUnresolvedBackend(
          deps,
          lease,
          lease.admission === undefined ? "missing-admission" : "backend-unresolved",
        );
      }
    } catch (error) {
      owners.set(lease.id, { error });
    }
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

function reclaimEvidenceUsable(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "inventoryEvidenceUsable" in error &&
    error.inventoryEvidenceUsable === true
  );
}

async function discoverBackend(
  backend: IsolationBackend,
  reclaim: boolean,
  progress: ReclaimProgress,
): Promise<Discovery> {
  if (backend.listLiveLeaseIds === undefined)
    return { evidence: { complete: false }, reclaim: "none" };
  let reclaimError: unknown;
  let evidenceUsable = true;
  if (reclaim && backend.reclaimOrphanedUnits !== undefined) {
    progress.reclaim = "failed";
    try {
      await backend.reclaimOrphanedUnits();
      progress.reclaim = "succeeded";
    } catch (error) {
      reclaimError = error;
      evidenceUsable = reclaimEvidenceUsable(error);
    }
  }
  try {
    const listing = await backend.listLiveLeaseIds();
    if (listing === "unsupported")
      return { evidence: { complete: false }, reclaim: progress.reclaim };
    if (!evidenceUsable)
      return { evidence: { complete: false, error: reclaimError }, reclaim: progress.reclaim };
    return { evidence: { complete: true, live: listing }, reclaim: progress.reclaim };
  } catch (error) {
    return { evidence: { complete: false, error }, reclaim: progress.reclaim };
  }
}

async function backendEvidence(
  backend: IsolationBackend,
  timeoutMs: number,
  reclaim: boolean,
): Promise<Discovery> {
  const progress: ReclaimProgress = { reclaim: "none" };
  try {
    const discovered = await bounded(discoverBackend(backend, reclaim, progress), timeoutMs);
    return discovered ?? { evidence: { complete: false }, reclaim: progress.reclaim };
  } catch (error) {
    return { evidence: { complete: false, error }, reclaim: progress.reclaim };
  }
}

function ownerEvidence(
  owner: Owner | undefined,
  inventories: ReadonlyMap<IsolationBackend, Discovery>,
): Evidence {
  if (owner === undefined) return { complete: false };
  if ("error" in owner) return { complete: false, error: owner.error };
  return inventories.get(owner.backend)?.evidence ?? { complete: false };
}

async function backendInventories(
  deps: NodeServiceDependencies,
  orphans: readonly StoredLease[],
  timeoutMs: number,
  startup: boolean,
  reclaimRetries: Set<IsolationBackend>,
  observeStartupLive: ObserveLive | undefined,
): Promise<ReadonlyMap<string, Evidence>> {
  const owners = inventoryOwners(deps, orphans);
  const ownedBackends = [...owners.values()].flatMap((owner) =>
    "backend" in owner ? [owner.backend] : [],
  );
  const backends = [...new Set([...ownedBackends, ...reclaimRetries])];
  const entries = await Promise.all(
    backends.map(async (backend) => {
      const reclaim = startup || reclaimRetries.has(backend);
      return [backend, await backendEvidence(backend, timeoutMs, reclaim)] as const;
    }),
  );
  for (const [backend, { evidence, reclaim }] of entries) {
    if (reclaim === "succeeded") reclaimRetries.delete(backend);
    if (reclaim === "failed") reclaimRetries.add(backend);
    if (evidence.complete) observeStartupLive?.(evidence.live);
  }
  const inventories = new Map(entries);
  return new Map(
    orphans.map((lease) => {
      const evidence = ownerEvidence(owners.get(lease.id), inventories);
      return [lease.id, evidence] as const;
    }),
  );
}

function overrideEvidence(deps: NodeServiceDependencies): Evidence {
  const lister = deps.liveLeaseIds?.bind(deps);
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
  reconcile(startup?: boolean, observeStartupLive?: ObserveLive): Promise<boolean>;
} {
  // Capture before async discovery so a lease created by this process never becomes an orphan.
  const orphans = new Map(store.unconfirmedUnits().map((lease) => [lease.id, lease]));
  const unconfirmed = new Set(orphans.keys());
  const reclaimRetries = new Set<IsolationBackend>();

  function settling(lease: StoredLease, observedAtS: number): boolean {
    // Binding exec verbs proves the first createLease returned. A replacement instead writes
    // unitReplacementAtS before the replacement create. Until either window expires, an empty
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

  async function reconcileBackends(
    observedAtS: number,
    startup: boolean,
    observeStartupLive: ObserveLive | undefined,
  ): Promise<boolean> {
    const inventories = await backendInventories(
      deps,
      [...orphans.values()],
      inventoryTimeoutMs,
      startup,
      reclaimRetries,
      observeStartupLive,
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

  async function reconcile(startup = false, observeStartupLive?: ObserveLive): Promise<boolean> {
    if (
      orphans.size === 0 &&
      reclaimRetries.size === 0 &&
      (!startup || deps.liveLeaseIds === undefined)
    )
      return false;
    // The inventory observes Podman when discovery starts, not when a slow listing returns.
    const observedAtS = now();
    if (deps.liveLeaseIds !== undefined) {
      const evidence = overrideEvidence(deps);
      if (!evidence.complete) {
        if ("error" in evidence) throw evidence.error;
        return false;
      }
      observeStartupLive?.(evidence.live);
      return stopMissing(missingFromEvidence(evidence, observedAtS));
    }
    return await reconcileBackends(observedAtS, startup, observeStartupLive);
  }

  let pending: Promise<boolean> | undefined;
  return {
    unconfirmed,
    reconcile: (startup, observeStartupLive): Promise<boolean> =>
      (pending ??= reconcile(startup, observeStartupLive).finally(() => {
        pending = undefined;
      })),
  };
}
