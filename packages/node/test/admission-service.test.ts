import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import * as node from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { catalogue, options, request, Scheduler, selectedClass } from "./admission-fixtures.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";

const immediate = { ...request, waitMs: 0 };

function configured(databasePath: string): node.AdmissionServiceOptions {
  return {
    ...options(),
    databasePath,
    epochSeconds: clock,
    pool: grant.pool,
    selectSlot: () => "admission-slot",
  };
}

// Kills: leaking the queue, store, scheduler constructor or policy evaluator through the package root.
test("only the admission, control-plane, data-plane, content store and reference credential entry points are exported as runtime values", () => {
  expect(Object.keys(node)).toEqual([
    "ClientContentStore",
    "ContentStoreRefusal",
    "LeaseStoreError",
    "NodeServiceError",
    "createAdmission",
    "createControlPlane",
    "createEd25519CredentialDecoder",
    "createEd25519CredentialVerifier",
    "createNodeService",
    "handleDataPlane",
  ]);
});

// Kills: constructing a grant separately from the persisted lease, dropping normalization or bypassing the store outbox.
test("expiry, grant metadata and resources agree with the stored lease", async () => {
  using database = temporaryDatabase();
  const small = { ...selectedClass, limits: { ...selectedClass.limits, memGiB: 1.25 } };
  const service = node.createAdmission({
    ...configured(database.path),
    catalogue: () => ({ ...catalogue(), classes: [small] }),
    priorityCap: () => 1,
    selectSlot: (classId, flavour) => {
      expect([classId, flavour]).toEqual(["small", "linux-container"]);
      return "admission-slot";
    },
  });
  const result = await service.acquire({ ...immediate, preemptible: false });
  service.close();
  expect(result).toMatchObject({
    kind: "granted",
    selectedClass: small,
    flavour: "linux-container",
    ttlS: 60,
    effectivePriority: 1,
    preemptible: true,
    lease: {
      class: "small",
      kind: "check",
      client: request.client,
      slot: "admission-slot",
      memGiB: 1.25,
      cpuPct: 10,
      createdAtS: 100,
      expiresAtS: 160,
      admission: { flavour: "linux-container", effectivePriority: 1, preemptible: true },
    },
  });
  if (!("kind" in result) || result.kind !== "granted") throw new Error("Expected admission grant");
  expect(result.lease.id).toMatch(/^[0-9a-f]{32}$/);
  const store = new LeaseStore(database.path, clock);
  expect(store.list(request.client).leases).toEqual([result.lease]);
  expect(store.readEvents(request.client, 0, 2)).toMatchObject([
    { kind: "acquire", leaseId: result.lease.id, expiresAtS: 160 },
  ]);
  store.close();
});

// Kills: taking preemptibility from the request or always granting a preemptible lease.
test("terminal ignores the caller's preemptible hint", async () => {
  using database = temporaryDatabase();
  const terminal = { ...selectedClass, kind: "terminal" } as const;
  const service = node.createAdmission({
    ...configured(database.path),
    catalogue: () => ({ ...catalogue(), classes: [terminal] }),
  });
  expect(
    await service.acquire({ ...immediate, kind: "terminal", preemptible: true }),
  ).toMatchObject({
    kind: "granted",
    preemptible: false,
    lease: { admission: { preemptible: false } },
  });
  service.close();
});

// Kills: ignoring D14's atomic recheck, ignoring cleanup-pending reservations, or misreporting the first store conflict.
test.each([
  [2, 10, 10, "PoolMemoryExhausted"],
  [10, 10, 10, "CpuQuotaExhausted"],
  [10, 1000, 1, "ConcurrencyCap"],
] as const)(
  "stale snapshot cannot bypass atomic pool limits (%s GiB, %s CPU, %s slots)",
  async (memGiB, cpuQuotaPct, total, reason) => {
    using database = temporaryDatabase();
    const writer = new LeaseStore(database.path, clock);
    const service = node.createAdmission({
      ...configured(database.path),
      snapshot: () => ({
        pool: { memGiB, usedGiB: 0, cpuQuotaPct, slots: { total, used: 0 } },
        grantedCpuPct: 0,
        unmeasuredCommitmentsGiB: 0,
      }),
    });
    expect(writer.acquire(grant, limits).granted).toBe(true);
    expect(writer.release(grant.id, grant.client).changed).toBe(true);
    expect(await service.acquire(immediate)).toEqual({ reason });
    expect(writer.list(request.client).leases).toEqual([]);
    expect(writer.readEvents(request.client, 0, 2)).toEqual([]);
    service.close();
    writer.close();
  },
);

// Kills: turning a failed store transaction into a grant or into a pool conflict.
test("commit errors roll back the lease and have a distinct outcome", async () => {
  using database = temporaryDatabase();
  const service = node.createAdmission(configured(database.path));
  using db = new Database(database.path);
  db.run(`CREATE TRIGGER reject_acquire BEFORE INSERT ON events WHEN NEW.kind = 'acquire'
    BEGIN SELECT RAISE(FAIL, 'outbox unavailable'); END`);
  expect(await service.acquire(immediate)).toEqual({ kind: "failed", failure: "commit" });
  expect(db.query("SELECT id FROM leases").all()).toEqual([]);
  expect(db.query("SELECT id FROM events").all()).toEqual([]);
  service.close();
});

// Kills: checking the deadline only before placement, or allowing a late write after the admission decision.
test("the store rechecks the deadline before writing the lease", async () => {
  using database = temporaryDatabase();
  const scheduler = new Scheduler();
  const service = node.createAdmission({
    ...configured(database.path),
    scheduler,
    selectSlot: () => {
      scheduler.time = request.waitMs;
      return "admission-slot";
    },
  });
  expect(await service.acquire(request)).toEqual({ kind: "failed", failure: "deadline" });
  expect(await service.acquire(immediate)).toMatchObject({ kind: "granted" });
  const store = new LeaseStore(database.path, clock);
  expect(store.list(request.client).leases).toHaveLength(1);
  expect(store.readEvents(request.client, 0, 2)).toHaveLength(1);
  store.close();
  service.close();
});

// Kills: refusing exact fractional memory capacity in the atomic store, or overcommitting by one GiB.
test("atomic admission admits exact fractional capacity and refuses the next GiB", () => {
  const store = new LeaseStore(":memory:", clock);
  const cap = { ...limits, memGiB: 4.25 };
  expect(store.acquire({ ...grant, memGiB: 3.25 }, cap).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "b", slot: "s2", memGiB: 1 }, cap).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "c", slot: "s3", memGiB: 1 }, cap)).toMatchObject({
    granted: false,
    reason: "PoolMemoryExhausted",
  });
  store.close();
});
