import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LeaseStore } from "../src/index.js";

// Kills: admitting a second active lease above the pool limit.
test("admission is bounded", () => {
  const store = new LeaseStore(
    ":memory:",
    () => 100,
    () => new Set(),
  );
  const input = {
    id: "a",
    client: "c",
    kind: "check",
    classId: "class",
    pool: "p",
    slot: "s",
    epoch: 1,
    ttl: 10,
    maxTtl: 20,
    idleTtl: null,
    maxConcurrent: 1,
  };
  expect(store.acquire(input)).toBe(true);
  expect(store.acquire({ ...input, id: "b", slot: "s2" })).toBe(false);
  store.close();
});

// Kills: renewal extending beyond the original class cap or shortening a lease.
test("renewal respects grant and existing expiry", () => {
  let now = 100;
  const store = new LeaseStore(
    ":memory:",
    () => now,
    () => new Set(),
  );
  const input = {
    id: "a",
    client: "c",
    kind: "check",
    classId: "class",
    pool: "p",
    slot: "s",
    epoch: 1,
    ttl: 10,
    maxTtl: 20,
    idleTtl: null,
    maxConcurrent: 1,
  };
  expect(store.acquire(input)).toBe(true);
  expect(store.renew("a", "other", 30)).toBeNull();
  expect(store.renew("a", "c", 1)).toBe(110);
  now = 109;
  expect(store.renew("a", "c", 50)).toBe(120);
  now = 120;
  expect(store.renew("a", "c", 1)).toBeNull();
  expect(store.list()[0]?.state).toBe("expired");
  store.close();
});

// Kills: allowing a terminal lease to transition again or occupy capacity.
test("terminal transitions are final", () => {
  for (const action of ["release", "preempt"] as const) {
    const store = new LeaseStore(
      ":memory:",
      () => 100,
      () => new Set(),
    );
    const input = {
      id: "a",
      client: "c",
      kind: "check",
      classId: "class",
      pool: "p",
      slot: "s",
      epoch: 1,
      ttl: 10,
      maxTtl: 20,
      idleTtl: null,
      maxConcurrent: 1,
    };
    expect(store.acquire(input)).toBe(true);
    expect(store[action]("a")).toBe(true);
    expect(store[action]("a")).toBe(false);
    expect(store.touch("a")).toBe(false);
    expect(store.renew("a", "c", 1)).toBeNull();
    expect(store.acquire({ ...input, id: "b" })).toBe(true);
    expect(store.list()[0]?.state).toBe(action === "release" ? "released" : "preempted");
    store.close();
  }
});

// Kills: applying idle expiry to a running verb or using an inclusive expiry boundary.
test("idle and absolute deadlines", () => {
  let now = 100;
  const store = new LeaseStore(
    ":memory:",
    () => now,
    () => new Set(),
  );
  expect(
    store.acquire({
      id: "a",
      client: "c",
      kind: "scratch",
      classId: "class",
      pool: "p",
      slot: "s",
      epoch: 1,
      ttl: 20,
      maxTtl: 20,
      idleTtl: 5,
      maxConcurrent: 1,
    }),
  ).toBe(true);
  now = 104;
  expect(store.beginActivity("a")).toBe(true);
  now = 106;
  store.expirySweep();
  expect(store.list()[0]?.state).toBe("active");
  expect(store.finishActivity("a", true)).toBe(true);
  now = 110;
  store.expirySweep();
  expect(store.list()[0]?.state).toBe("active");
  now = 111;
  store.expirySweep();
  store.expirySweep();
  expect(store.list()[0]?.reason).toBe("idle");
  expect(store.finishActivity("a", true)).toBe(false);
  store.close();
});

// Kills: expiring every lease on restart or reviving a missing unit.
test("restart reconciles deadlines and live units and preserves retired slots", () => {
  const path = join(mkdtempSync(join(tmpdir(), "cell-node-")), "leases.sqlite");
  let now = 100;
  const input = {
    id: "live",
    client: "c",
    kind: "check",
    classId: "class",
    pool: "p",
    slot: "s",
    epoch: 1,
    ttl: 10,
    maxTtl: 20,
    idleTtl: null,
    maxConcurrent: 5,
  };
  let store = new LeaseStore(
    path,
    () => now,
    () => new Set(),
  );
  expect(store.acquire(input)).toBe(true);
  expect(store.acquire({ ...input, id: "missing", slot: "s2" })).toBe(true);
  expect(store.acquire({ ...input, id: "due", slot: "s3", ttl: 2 })).toBe(true);
  store.retireSlot("retired");
  store.close();
  now = 102;
  store = new LeaseStore(
    path,
    () => now,
    () => new Set(["live", "due"]),
  );
  expect(store.list().map((lease) => [lease.id, lease.state, lease.reason])).toEqual([
    ["due", "expired", "absolute"],
    ["live", "active", null],
    ["missing", "expired", "unit_missing"],
  ]);
  expect(store.acquire({ ...input, id: "new", slot: "retired" })).toBe(false);
  store.close();
});

// Kills: counting and inserting outside the same cross-process immediate transaction.
test("competing processes cannot over-admit", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "cell-node-")), "leases.sqlite");
  const initial = new LeaseStore(
    path,
    () => 100,
    () => new Set(),
  );
  initial.close();
  const executable = Bun.which("bun");
  expect(executable).not.toBeNull();
  if (executable === null) throw new Error("Bun executable unavailable");
  const child = (id: string): ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> =>
    Bun.spawn([executable, join(import.meta.dir, "contend.ts"), path, id], {
      stdout: "pipe",
      stderr: "pipe",
    });
  const first = child("first");
  const second = child("second");
  const [a, b, codeA, codeB] = await Promise.all([
    new Response(first.stdout).text(),
    new Response(second.stdout).text(),
    first.exited,
    second.exited,
  ]);
  expect([
    codeA,
    codeB,
    await new Response(first.stderr).text(),
    await new Response(second.stderr).text(),
  ]).toEqual([0, 0, "", ""]);
  expect([a.trim(), b.trim()].sort()).toEqual(["false", "true"]);
});
