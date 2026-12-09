import { expect, test } from "bun:test";
import { join } from "node:path";

import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";

// Kills: admitting a second active lease above the pool limit.
test("admission is bounded", () => {
  const store = new LeaseStore(":memory:", clock);
  const cap = { ...limits, slots: 1 };
  expect(store.acquire(grant, cap).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "b", slot: "s2" }, cap).granted).toBe(false);
  store.close();
});

// Kills: renewal extending beyond the original class cap or shortening a lease.
test("renewal respects grant and existing expiry", () => {
  let now = 100;
  const store = new LeaseStore(":memory:", () => now);
  expect(store.acquire(grant, limits).granted).toBe(true);
  expect(store.renew("a", "other", 30).kind).toBe("not-owned");
  expect(store.renew("a", "c", 1)).toMatchObject({ kind: "renewed", expiresAtS: 110 });
  now = 109;
  expect(store.renew("a", "c", 50)).toMatchObject({ kind: "renewed", expiresAtS: 120 });
  now = 120;
  expect(store.renew("a", "c", 1).kind).toBe("expired");
  expect(store.list("c").leases[0]?.state).toBe("expired");
  store.close();
});

// Kills: letting a terminal lease transition again or reuse its slot before cleanup.
test("terminal transitions are final", () => {
  for (const action of ["release", "preempt"] as const) {
    const store = new LeaseStore(":memory:", clock);
    const end = (): boolean =>
      action === "release" ? store.release("a", "c").changed : store.preempt("a").changed;
    expect(store.acquire(grant, limits).granted).toBe(true);
    expect(end()).toBe(true);
    expect(end()).toBe(false);
    expect(store.beginActivity("a", "c").changed).toBe(false);
    expect(store.renew("a", "c", 1).kind).toBe("expired");
    const replacement = { ...grant, id: "b" };
    expect(store.acquire(replacement, limits).granted).toBe(false);
    expect(store.markCleaned("a").changed).toBe(true);
    expect(store.acquire(replacement, limits).granted).toBe(true);
    expect(store.list("c").leases[0]?.state).toBe(action === "release" ? "released" : "preempted");
    store.close();
  }
});

// Kills: expiring a running verb for idle or missing expiry at the deadline.
test("idle and absolute deadlines", () => {
  let now = 100;
  const store = new LeaseStore(":memory:", () => now);
  const scratch = { ...grant, kind: "scratch", ttlS: 20, idleTtlS: 5 } as const;
  expect(store.acquire(scratch, limits).granted).toBe(true);
  now = 104;
  expect(store.beginActivity("a", "c").changed).toBe(true);
  now = 106;
  expect(store.expireDue().leases).toEqual([]);
  expect(store.list("c").leases[0]?.state).toBe("active");
  expect(store.finishActivity("a", "c", true).changed).toBe(true);
  now = 110;
  expect(store.expireDue().leases).toEqual([]);
  expect(store.list("c").leases[0]?.state).toBe("active");
  now = 111;
  expect(store.expireDue().leases).toMatchObject([{ reason: "idle" }]);
  expect(store.expireDue().leases).toEqual([]);
  expect(store.list("c").leases[0]?.reason).toBe("idle");
  expect(store.finishActivity("a", "c", true).changed).toBe(false);
  store.close();
});

// Kills: expiring every lease on restart or reviving a missing unit.
test("restart reconciles deadlines and live units and preserves retired slots", () => {
  using database = temporaryDatabase();
  let now = 100;
  let store = new LeaseStore(database.path, () => now);
  expect(store.acquire({ ...grant, id: "live" }, limits).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "missing", slot: "s2" }, limits).granted).toBe(true);
  expect(store.acquire({ ...grant, id: "due", slot: "s3", ttlS: 2 }, limits).granted).toBe(true);
  expect(store.retireSlot(grant.pool, "retired", "cleanup failed").changed).toBe(true);
  store.close();
  now = 102;
  store = new LeaseStore(
    database.path,
    () => now,
    () => new Set(["live", "due"]),
  );
  expect(store.list("c").leases.map(({ id, state, reason }) => [id, state, reason])).toEqual([
    ["due", "expired", "absolute"],
    ["live", "active", null],
    ["missing", "expired", "unit_missing"],
  ]);
  expect(store.acquire({ ...grant, id: "new", slot: "retired" }, limits).granted).toBe(false);
  store.close();
});

// Kills: counting and inserting outside the same cross-process immediate transaction.
test("competing processes cannot over-admit", async () => {
  using database = temporaryDatabase();
  const initial = new LeaseStore(database.path, clock);
  initial.close();
  const executable = Bun.which("bun");
  expect(executable).not.toBeNull();
  if (executable === null) throw new Error("Bun executable unavailable");
  const children = ["first", "second"].map((id) =>
    Bun.spawn([executable, join(import.meta.dir, "contend.ts"), database.path, id, "slots"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const results = await Promise.all(
    children.map(async (child) => ({
      stdout: await new Response(child.stdout).text(),
      stderr: await new Response(child.stderr).text(),
      code: await child.exited,
    })),
  );
  expect(results.map(({ code, stderr }) => [code, stderr])).toEqual([
    [0, ""],
    [0, ""],
  ]);
  expect(results.map(({ stdout }) => stdout.trim()).sort()).toEqual([
    "ready\nfalse",
    "ready\ntrue",
  ]);
});
