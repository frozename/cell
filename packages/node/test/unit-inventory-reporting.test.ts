import type { IsolationBackend } from "@cell/executor";

import { expect, test } from "bun:test";

import type { NodeServiceDependencies } from "../src/index.js";

import { LeaseStore } from "../src/lease-store.js";
import { unitInventory } from "../src/node-service/unit-inventory.js";
import { grant, limits } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";

function seedLease(store: LeaseStore, admitted: boolean, id = "a"): void {
  const input = admitted
    ? {
        ...grant,
        id,
        slot: id,
        admission: {
          flavour: "linux-container" as const,
          effectivePriority: 0 as const,
          preemptible: false,
        },
      }
    : { ...grant, id, slot: id };
  const acquired = store.acquire(input, limits);
  if (!acquired.granted) throw new Error("seed lease was not granted");
}

function dependencies(patch: Partial<NodeServiceDependencies>): NodeServiceDependencies {
  const { liveLeaseIds: _liveLeaseIds, ...defaults } = configure(":memory:").deps;
  return { ...defaults, ...patch };
}

function backend(
  reclaim: () => Promise<void>,
  list: () => Promise<ReadonlySet<string>>,
): IsolationBackend {
  return {
    flavour: "linux-container",
    probe: (): Promise<{ available: boolean; detail: string }> =>
      Promise.resolve({ available: true, detail: "available" }),
    reclaimOrphanedUnits: reclaim,
    listLiveLeaseIds: list,
  };
}

// Kills: leaving a legacy lease without admission out of the inventory without reporting it.
test("every sweep reports an orphan lease without admission", async (): Promise<void> => {
  const store = new LeaseStore(":memory:", () => 100);
  seedLease(store, false);
  const diagnostics: unknown[] = [];
  const controlDiagnostics: unknown[] = [];
  const inventory = unitInventory(
    dependencies({
      onDiagnostic(diagnostic: unknown): void {
        controlDiagnostics.push(diagnostic);
      },
      onInventoryDiagnostic(diagnostic: unknown): void {
        diagnostics.push(diagnostic);
      },
    }),
    store,
    () => 200,
    60,
    10,
  );
  await inventory.reconcile(true);
  await inventory.reconcile();
  expect(diagnostics).toEqual([
    { kind: "inventory-backend-unresolved", leaseId: "a", reason: "missing-admission" },
    { kind: "inventory-backend-unresolved", leaseId: "a", reason: "missing-admission" },
  ]);
  expect(controlDiagnostics).toEqual([]);
  expect(inventory.unconfirmed.has("a")).toBe(true);
  store.close();
});

// Kills: leaving an orphan whose backend cannot be resolved out of the inventory without reporting it.
test("every sweep reports an orphan lease whose backend is unresolved", async (): Promise<void> => {
  const store = new LeaseStore(":memory:", () => 100);
  seedLease(store, true);
  const diagnostics: unknown[] = [];
  const controlDiagnostics: unknown[] = [];
  const inventory = unitInventory(
    dependencies({
      resolveBackend: (): undefined => undefined,
      onDiagnostic(diagnostic: unknown): void {
        controlDiagnostics.push(diagnostic);
      },
      onInventoryDiagnostic(diagnostic: unknown): void {
        diagnostics.push(diagnostic);
      },
    }),
    store,
    () => 200,
    60,
    10,
  );
  await inventory.reconcile(true);
  await inventory.reconcile();
  expect(diagnostics).toEqual([
    { kind: "inventory-backend-unresolved", leaseId: "a", reason: "backend-unresolved" },
    { kind: "inventory-backend-unresolved", leaseId: "a", reason: "backend-unresolved" },
  ]);
  expect(controlDiagnostics).toEqual([]);
  expect(inventory.unconfirmed.has("a")).toBe(true);
  store.close();
});

// Kills: a regression in the preserved retry behavior: dropping the reclaim retry mark when a timed-out reclaim later settles.
test("a timed-out reclaim keeps its retry mark for the next sweep", async (): Promise<void> => {
  const store = new LeaseStore(":memory:", () => 100);
  seedLease(store, true);
  const gate = Promise.withResolvers<undefined>();
  let reclaims = 0;
  let listings = 0;
  const resolved = backend(
    (): Promise<void> => {
      reclaims += 1;
      return reclaims === 1 ? gate.promise : Promise.resolve();
    },
    (): Promise<ReadonlySet<string>> => {
      listings += 1;
      return Promise.resolve(new Set(["a"]));
    },
  );
  const inventory = unitInventory(
    dependencies({ resolveBackend: (): IsolationBackend => resolved }),
    store,
    () => 200,
    60,
    5,
  );
  await inventory.reconcile(true);
  expect(reclaims).toBe(1);
  expect(listings).toBe(0);
  gate.resolve(undefined);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  await inventory.reconcile();
  expect(reclaims).toBe(2);
  await inventory.reconcile();
  expect(reclaims).toBe(2);
  expect(listings).toBeGreaterThan(0);
  store.close();
});

// Kills: coupling a shielded orphan's reclaim retry to inventory evidence, so its aggregate
// rejection hides every other live id the backend did report.
test("a shielded orphan's reclaim retry does not suppress inventory evidence", async (): Promise<void> => {
  const store = new LeaseStore(":memory:", () => 100);
  seedLease(store, true, "shielded");
  seedLease(store, true, "unrelated");
  let reclaims = 0;
  const skipped = Object.assign(
    new AggregateError(
      [new Error("Orphan dependency fetch removal skipped before dispatch: cell.fetch-shielded")],
      "Orphan dependency fetch removal could not be proven",
    ),
    { inventoryEvidenceUsable: true },
  );
  const resolved = backend(
    (): Promise<void> => {
      reclaims += 1;
      return Promise.reject(skipped);
    },
    (): Promise<ReadonlySet<string>> => Promise.resolve(new Set(["shielded"])),
  );
  const inventory = unitInventory(
    dependencies({ resolveBackend: (): IsolationBackend => resolved }),
    store,
    () => 200,
    60,
    10,
  );
  await inventory.reconcile(true);
  expect(reclaims).toBe(1);
  expect(store.lookupLease("shielded")?.state).toBe("active");
  expect(store.lookupLease("unrelated")?.state).toBe("expired");
  expect(inventory.unconfirmed.has("shielded")).toBe(true);
  expect(inventory.unconfirmed.has("unrelated")).toBe(false);
  await inventory.reconcile();
  expect(reclaims).toBe(2);
  store.close();
});

// Kills: dropping a backend's reclaim retry mark when the last unconfirmed lease row is reconciled.
test("a marked backend is retried after its last row clears", async (): Promise<void> => {
  const store = new LeaseStore(":memory:", () => 100);
  seedLease(store, true, "unrelated");
  let reclaims = 0;
  const skipped = Object.assign(
    new AggregateError(
      [new Error("Orphan dependency fetch removal skipped before dispatch: cell.fetch-shielded")],
      "Orphan dependency fetch removal could not be proven",
    ),
    { inventoryEvidenceUsable: true },
  );
  const resolved = backend(
    (): Promise<void> => {
      reclaims += 1;
      return reclaims === 1 ? Promise.reject(skipped) : Promise.resolve();
    },
    (): Promise<ReadonlySet<string>> => Promise.resolve(new Set<string>()),
  );
  const inventory = unitInventory(
    dependencies({ resolveBackend: (): IsolationBackend => resolved }),
    store,
    () => 200,
    60,
    10,
  );
  await inventory.reconcile(true);
  expect(reclaims).toBe(1);
  expect(inventory.unconfirmed.has("unrelated")).toBe(false);
  await inventory.reconcile();
  expect(reclaims).toBe(2);
  await inventory.reconcile();
  expect(reclaims).toBe(2);
  store.close();
});

// Kills: accepting inventory evidence from a backend whose orphan reclamation ran but failed.
test("an unproven orphan reclaim keeps inventory evidence inconclusive", async (): Promise<void> => {
  const store = new LeaseStore(":memory:", () => 100);
  seedLease(store, true);
  const resolved = backend(
    (): Promise<void> => Promise.reject(new Error("orphan removal failed")),
    (): Promise<ReadonlySet<string>> => Promise.resolve(new Set<string>()),
  );
  const inventory = unitInventory(
    dependencies({ resolveBackend: (): IsolationBackend => resolved }),
    store,
    () => 200,
    60,
    10,
  );
  await inventory.reconcile(true);
  expect(store.lookupLease("a")?.state).toBe("active");
  expect(inventory.unconfirmed.has("a")).toBe(true);
  store.close();
});

// Kills: swallowing a backend-resolution failure on a non-startup inventory sweep.
test("a non-startup sweep rethrows backend resolution failure", async (): Promise<void> => {
  const store = new LeaseStore(":memory:", () => 100);
  seedLease(store, true);
  const failure = new Error("backend registry failed");
  const inventory = unitInventory(
    dependencies({
      resolveBackend: (): never => {
        throw failure;
      },
    }),
    store,
    () => 200,
    60,
    10,
  );
  await inventory.reconcile(true);
  const thrown = await inventory.reconcile().then(
    (): undefined => undefined,
    (error: unknown): unknown => error,
  );
  expect(thrown).toBe(failure);
  expect(inventory.unconfirmed.has("a")).toBe(true);
  store.close();
});
