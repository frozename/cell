import { expect, test } from "bun:test";

import * as entry from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, grantSnapshot, limits, temporaryDatabase } from "./fixtures.js";

// Kills: admitting over a pool's concurrent slots, memory or CPU, or treating zero CPU as unlimited.
test("admission is bounded by each pool dimension", () => {
  const store = new LeaseStore(":memory:", clock);
  expect(store.acquire(grant, { ...limits, cpuQuotaPct: 0 }).granted).toBe(false);
  expect(store.acquire(grant, limits).granted).toBe(true);
  const next = { ...grant, id: "b", slot: "s2" };
  expect(store.acquire(next, { ...limits, slots: 1 }).granted).toBe(false);
  expect(store.acquire(next, { ...limits, memGiB: 5 }).granted).toBe(false);
  expect(store.acquire(next, { ...limits, cpuQuotaPct: 199 }).granted).toBe(false);
  expect(store.acquire({ ...next, slot: grant.slot }, limits).granted).toBe(false);
  expect(store.acquire({ ...grant, slot: next.slot }, limits).granted).toBe(false);
  expect(store.acquire(next, { slots: 2, memGiB: 6, cpuQuotaPct: 200 }).granted).toBe(true);
  expect(
    store.acquire(
      { ...grant, id: "other", pool: "other" },
      { slots: 1, memGiB: 3, cpuQuotaPct: 100 },
    ).granted,
  ).toBe(true);
  store.close();
});

// Kills: renewal extending beyond the original class cap, shortening the lease, or conflating result cases.
test("renewal respects grant and existing expiry", () => {
  let now = 100;
  const store = new LeaseStore(":memory:", () => now);
  expect(store.acquire(grant, limits).granted).toBe(true);
  expect(store.renew("a", "other", 30).kind).toBe("not-owned");
  expect(store.renew("absent", "c", 30).kind).toBe("unknown");
  expect(store.renew("a", "c", 1)).toMatchObject({ kind: "renewed", expiresAtS: 110 });
  now = 109;
  expect(store.renew("a", "c", 50)).toMatchObject({ kind: "renewed", expiresAtS: 120 });
  now = 120;
  expect(store.renew("a", "c", 1).kind).toBe("expired");
  expect(store.list("c").leases[0]?.state).toBe("expired");
  store.close();
});

// Kills: transitioning a terminal lease again, reclaiming its capacity before cleanup, or cleaning an active lease.
test.each(["release", "preempt", "expire"] as const)(
  "terminal transition %s holds its slot until cleanup",
  (action) => {
    let now = 100;
    const store = new LeaseStore(":memory:", () => now);
    const end = (): string[] => {
      switch (action) {
        case "release": {
          return store.release("a", "c").transitions.map((event) => event.kind);
        }
        case "preempt": {
          return store.preempt("a").transitions.map((event) => event.kind);
        }
        case "expire": {
          now = 110;
          return store.expireDue().transitions.map((event) => event.kind);
        }
      }
    };
    expect(store.acquire(grant, limits).granted).toBe(true);
    expect(store.markCleaned("a").transitions).toEqual([]);
    expect(end()).toEqual([action]);
    expect(end()).toEqual([]);
    expect(store.beginActivity("a", "c").changed).toBe(false);
    expect(store.finishActivity("a", "c", true).changed).toBe(false);
    expect(store.renew("a", "c", 1).kind).toBe("expired");
    expect(store.list("c").leases[0]).toMatchObject({
      cleanupPending: true,
      state: action === "release" ? "released" : action === "preempt" ? "preempted" : "expired",
      expiresAtS: 110,
    });
    const replacement = { ...grant, id: "b" };
    expect(store.acquire(replacement, limits).granted).toBe(false);
    expect(store.acquire({ ...replacement, slot: "new" }, { ...limits, slots: 1 }).granted).toBe(
      false,
    );
    expect(store.acquire({ ...replacement, slot: "new" }, { ...limits, memGiB: 3 }).granted).toBe(
      false,
    );
    expect(
      store.acquire({ ...replacement, slot: "new" }, { ...limits, cpuQuotaPct: 100 }).granted,
    ).toBe(false);
    expect(store.markCleaned("a").transitions.map((event) => event.kind)).toEqual(["cleaned"]);
    expect(store.markCleaned("a").transitions).toEqual([]);
    expect(store.acquire(replacement, { slots: 1, memGiB: 3, cpuQuotaPct: 100 }).granted).toBe(
      true,
    );
    expect(store.markCleaned("a").changed).toBe(false);
    expect(store.acquire({ ...grant, id: "third" }, limits).granted).toBe(false);
    store.close();
  },
);

// Kills: expiring an in-progress verb for idle, extending idle on failure/renewal, or firing after the exact deadline.
test("idle time starts only at successful activity completion and absolute expiry overrides busy", () => {
  let now = 100;
  const store = new LeaseStore(":memory:", () => now);
  const scratch = { ...grant, kind: "scratch", ttlS: 20, idleTtlS: 5 } as const;
  expect(store.acquire(scratch, limits).granted).toBe(true);
  expect(store.acquire({ ...scratch, id: "busy", slot: "s2" }, limits).granted).toBe(true);
  now = 104;
  expect(store.beginActivity("a", "c").changed).toBe(true);
  expect(store.beginActivity("busy", "c").changed).toBe(true);
  now = 106;
  expect(store.expireDue().leases).toEqual([]);
  expect(store.finishActivity("a", "c", true).changed).toBe(true);
  now = 110;
  expect(store.expireDue().leases).toEqual([]);
  expect(store.beginActivity("a", "c").changed).toBe(true);
  expect(store.finishActivity("a", "c", false).changed).toBe(true);
  expect(store.renew("a", "c", 1).kind).toBe("renewed");
  now = 111;
  expect(store.expireDue().leases).toMatchObject([{ id: "a", reason: "idle", lastActivityS: 106 }]);
  expect(store.expireDue().leases).toEqual([]);
  expect(store.finishActivity("a", "c", true).changed).toBe(false);
  now = 120;
  expect(store.expireDue().leases).toMatchObject([{ id: "busy", reason: "absolute" }]);
  store.close();
});

// Kills: a release, activity, renew or list operation changing or disclosing another client's lease.
test("client operations scope ownership and incidental expiry", () => {
  let now = 100;
  const store = new LeaseStore(":memory:", () => now);
  expect(store.acquire({ ...grant, idleTtlS: 5 }, limits).granted).toBe(true);
  expect(
    store.acquire({ ...grant, id: "b", client: "other", slot: "s2", ttlS: 2 }, limits).granted,
  ).toBe(true);
  expect(store.release("a", "other")).toEqual(store.release("missing", "other"));
  expect(store.release("a", "other").changed).toBe(false);
  expect(store.beginActivity("a", "other").changed).toBe(false);
  expect(store.beginActivity("a", "c").changed).toBe(true);
  expect(store.finishActivity("a", "other", true).changed).toBe(false);
  expect(store.renew("a", "other", 20).kind).toBe("not-owned");
  now = 106;
  expect(store.list("c")).toMatchObject({
    leases: [{ id: "a", state: "active" }],
    transitions: [],
  });
  expect(store.readEvents("other", 0, 10).map((event) => event.kind)).toEqual(["acquire"]);
  expect(store.list("other")).toMatchObject({
    leases: [{ id: "b", state: "expired", reason: "absolute" }],
    transitions: [{ leaseId: "b", kind: "expire" }],
  });
  expect(store.finishActivity("a", "c", false).changed).toBe(true);
  expect(store.list("c")).toMatchObject({
    leases: [{ id: "a", state: "expired", reason: "idle" }],
    transitions: [{ leaseId: "a", kind: "expire" }],
  });
  expect(store.finishActivity("a", "c", true).changed).toBe(false);
  store.close();
});

// Kills: expiring all leases on restart, ignoring a missing unit, or freeing a retired or uncleaned slot on reopen.
test("restart reconciles deadlines and live units and preserves retired slots", () => {
  using database = temporaryDatabase();
  let now = 100;
  let store = new LeaseStore(database.path, () => now);
  expect(store.acquire({ ...grant, id: "live" }, limits).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "missing", slot: "s2" }, limits).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "due", slot: "s3", ttlS: 2 }, limits).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "failed", slot: "retired" }, limits).granted).toBe(true);
  expect(store.release("failed", "c").changed).toBe(true);
  expect(store.retireSlot("p", "retired", "cleanup failed").changed).toBe(true);
  store.close();
  now = 102;
  store = new LeaseStore(
    database.path,
    () => now,
    () => new Set(["live", "due"]),
  );
  expect(
    store
      .list("c")
      .leases.map(({ id, state, reason, cleanupPending }) => [id, state, reason, cleanupPending]),
  ).toEqual([
    ["due", "expired", "absolute", true],
    ["failed", "released", null, true],
    ["live", "active", null, false],
    ["missing", "expired", "unit_missing", true],
  ]);
  expect(store.markCleaned("failed").changed).toBe(true);
  expect(store.acquire({ ...grant, id: "new", slot: "retired" }, limits).granted).toBe(false);
  expect(
    store.acquire({ ...grant, id: "new", slot: "retired", pool: "other" }, limits).granted,
  ).toBe(true);
  expect(store.acquire({ ...grant, id: "replacement", slot: "s3" }, limits).granted).toBe(false);
  expect(
    store
      .readEvents("c", 0, 20)
      .filter((event) => event.kind === "expire")
      .map((event) => event.reason),
  ).toEqual(["absolute", "unit_missing"]);
  store.close();
});

// Kills: treating an omitted lister as an empty set, or preserving stale busy counters through restart expiry.
test("restart without a lister checks only deadlines and resets busy", () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  expect(initial.acquire({ ...grant, id: "idle-due", idleTtlS: 2 }, limits).granted).toBe(true);
  expect(
    initial.acquire({ ...grant, id: "absolute-due", slot: "s2", ttlS: 2 }, limits).granted,
  ).toBe(true);
  expect(
    initial.acquire({ ...grant, id: "survivor", slot: "s3", idleTtlS: 5 }, limits).granted,
  ).toBe(true);
  for (const id of ["idle-due", "survivor"]) {
    expect(initial.beginActivity(id, "c").changed).toBe(true);
  }
  initial.close();
  let now = 102;
  const store = new LeaseStore(database.path, () => now);
  expect(store.list("c").leases.map(({ id, reason }) => [id, reason])).toEqual([
    ["absolute-due", "absolute"],
    ["idle-due", "idle"],
    ["survivor", null],
  ]);
  expect(store.finishActivity("survivor", "c", true).changed).toBe(false);
  now = 105;
  expect(store.expireDue().leases).toMatchObject([{ id: "survivor", reason: "idle" }]);
  store.close();
});

// Kills: accepting invalid numeric grants or persisting milliseconds, a rounded deadline, or the old epoch column.
test("grants persist bounded integer seconds and resource fields", () => {
  const store = new LeaseStore(":memory:", clock);
  for (const field of ["cpuPct", "ttlS", "maxTtlS", "idleTtlS"] as const) {
    for (const value of [
      0,
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => store.acquire({ ...grant, [field]: value }, limits)).toThrow(field);
    }
  }
  for (const memGiB of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => store.acquire({ ...grant, memGiB }, limits)).toThrow("memGiB");
  }
  expect(() => store.acquire({ ...grant, maxTtlS: Number.MAX_SAFE_INTEGER }, limits)).toThrow(
    "maximum expiry",
  );
  expect(store.acquire({ ...grant, ttlS: 25 }, limits).granted).toBe(true);
  expect(store.list("c").leases).toEqual([
    {
      id: "a",
      client: "c",
      kind: "check",
      class: "class-a",
      pool: "p",
      slot: "s",
      memGiB: 3,
      cpuPct: 100,
      createdAtS: 100,
      expiresAtS: 120,
      lastActivityS: 100,
      maxTtlS: 20,
      idleTtlS: null,
      state: "active",
      reason: null,
      cleanupPending: false,
      unitReplacementAtS: null,
      grant: grantSnapshot,
    },
  ]);
  expect("touch" in store).toBe(false);
  store.close();
});

// Kills: exposing an internal store API through the node package entry point.
test("the lease store is not a public handler", () => {
  expect("LeaseStore" in entry).toBe(false);
});
