import { expect, test } from "bun:test";

import type { AdmissionResult, AdmissionScheduler } from "../src/admission.js";

import { request, setup } from "./admission-fixtures.js";

const longWait = 30_000;

// Kills: counting a pending acquire whose own client is at its lease limit as higher-priority pending.
test("a pending acquire refused by its client quota does not block lower priority", async () => {
  const { queue, state, scheduler } = setup({
    activeLeaseCount: (client) => (client === "greedy" ? 1 : 0),
  });
  state.load = 0;
  const greedy = queue.acquire({ ...request, client: "greedy", priority: 3, waitMs: longWait });
  const victim = await queue.acquire({ ...request, client: "victim", priority: 1, waitMs: 0 });
  expect(victim).toMatchObject({ kind: "granted", effectivePriority: 1 });
  scheduler.advance(longWait);
  expect(await greedy).toEqual({ reason: "ClientQuotaExceeded" });
  expect(state.commits).toBe(1);
});

// Kills: deciding a pending acquire's client eligibility once at enqueue time instead of per evaluation.
test("a pending acquire blocks lower priority again once its client is under its limit", async () => {
  const active = { greedy: 1 };
  const { queue, state, scheduler } = setup({
    activeLeaseCount: (client) => (client === "greedy" ? active.greedy : 0),
  });
  state.load = 0;
  const greedy = queue.acquire({ ...request, client: "greedy", priority: 3, waitMs: longWait });
  const open = { ...request, client: "victim", priority: 1, waitMs: 0 };
  expect(await queue.acquire(open)).toMatchObject({ kind: "granted" });
  active.greedy = 0;
  expect(await queue.acquire(open)).toEqual({ reason: "ConcurrencyCap" });
  scheduler.wake();
  expect(await greedy).toMatchObject({ kind: "granted", effectivePriority: 3 });
});

// Kills: leaving the number of queued acquires unbounded across clients.
test("acquires beyond maxPending are refused and queue slots are reusable", async () => {
  const { queue, scheduler } = setup({ maxPending: 2 });
  const first = queue.acquire({ ...request, client: "a" });
  const second = queue.acquire({ ...request, client: "b" });
  expect(await queue.acquire({ ...request, client: "c" })).toEqual({
    kind: "queue-full",
    scope: "node",
  });
  expect(await queue.acquire({ ...request, client: "c", waitMs: 0 })).toEqual({
    reason: "LoadHigh",
  });
  scheduler.advance(request.waitMs);
  expect(await first).toEqual({ reason: "LoadHigh" });
  expect(await second).toEqual({ reason: "LoadHigh" });
  const third = queue.acquire({ ...request, client: "c" });
  scheduler.advance(scheduler.time + request.waitMs);
  expect(await third).toEqual({ reason: "LoadHigh" });
});

// Kills: bounding queued acquires globally but not per client, or counting another client's queue.
test("acquires beyond maxPendingPerClient are refused for that client only", async () => {
  const { queue, scheduler } = setup({ maxPendingPerClient: 1 });
  const first = queue.acquire({ ...request, client: "a" });
  expect(await queue.acquire({ ...request, client: "a" })).toEqual({
    kind: "queue-full",
    scope: "client",
  });
  const other = queue.acquire({ ...request, client: "b" });
  scheduler.advance(request.waitMs);
  expect(await first).toEqual({ reason: "LoadHigh" });
  expect(await other).toEqual({ reason: "LoadHigh" });
});

// Kills: applying the queue bound before evaluating the request, which refuses an acquire that needs no queueing.
test("a full queue still grants an acquire that passes every gate", async () => {
  const { queue, state } = setup({ maxPending: 1 });
  const queued = queue.acquire({ ...request, client: "a" });
  state.load = 0;
  const direct = await queue.acquire({ ...request, client: "b" });
  expect(direct).toMatchObject({ kind: "granted" });
  expect(await queued).toMatchObject({ kind: "granted" });
  expect(state.commits).toBe(2);
});

// Kills: accepting a negative, fractional or non-finite queue bound.
test("invalid queue bounds are rejected at construction", () => {
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => setup({ maxPending: bad })).toThrow(TypeError);
    expect(() => setup({ maxPendingPerClient: bad })).toThrow(TypeError);
  }
});

// Kills: a delete that skips the per-client total decrement, which locks a client out after its entries time out.
test("a client can queue again after its earlier entries timed out", async () => {
  const { queue, scheduler } = setup({ maxPendingPerClient: 1 });
  const first = queue.acquire(request);
  scheduler.advance(request.waitMs);
  expect(await first).toEqual({ reason: "LoadHigh" });
  const second = queue.acquire(request);
  scheduler.advance(scheduler.time + request.waitMs);
  expect(await second).toEqual({ reason: "LoadHigh" });
});

// Kills: checking the node-wide bound before the per-client bound, which misreports the refusal scope.
test("with both bounds full the refusal scope is the client", async () => {
  const { queue, scheduler } = setup({ maxPending: 1, maxPendingPerClient: 1 });
  const first = queue.acquire(request);
  expect(await queue.acquire(request)).toEqual({ kind: "queue-full", scope: "client" });
  expect(await queue.acquire({ ...request, client: "other" })).toEqual({
    kind: "queue-full",
    scope: "node",
  });
  scheduler.advance(request.waitMs);
  expect(await first).toEqual({ reason: "LoadHigh" });
});

// Kills: leaving a queued entry counted when it exits through refuseQueued.
test("a queued acquire refused as Draining releases its queue slot", async () => {
  const { queue, scheduler } = setup({ maxPending: 1, maxPendingPerClient: 1 });
  const first = queue.acquire({ ...request, waitMs: longWait });
  queue.refuseQueued("Draining");
  expect(await first).toEqual({ reason: "Draining" });
  const second = queue.acquire(request);
  scheduler.advance(scheduler.time + request.waitMs);
  expect(await second).toEqual({ reason: "LoadHigh" });
});

// Kills: releasing the queue slot only on a normal wait, so a throwing scheduler leaks it.
test("a scheduler wait that throws still releases the queue slot", async () => {
  const failing: AdmissionScheduler = {
    now: () => 0,
    wait: () => Promise.reject(new Error("scheduler failed")),
    wake: () => undefined,
  };
  const { queue } = setup({ maxPending: 1, maxPendingPerClient: 1, scheduler: failing });
  expect(await queue.acquire(request)).toEqual({ kind: "failed", failure: "provider" });
  expect(await queue.acquire(request)).toEqual({ kind: "failed", failure: "provider" });
  expect(await queue.acquire({ ...request, client: "other" })).toEqual({
    kind: "failed",
    failure: "provider",
  });
});

// Kills: asking the store for every blocked client once per waiter instead of once per wake.
test("one wake reads each queued client's lease count once, not once per waiter", async () => {
  const clients = 20;
  const reads = new Map<string, number>();
  const { queue, scheduler } = setup({
    activeLeaseCount: (client) => {
      reads.set(client, (reads.get(client) ?? 0) + 1);
      return client.startsWith("blocked") ? 1 : 0;
    },
  });
  const waiting: Promise<AdmissionResult>[] = [];
  for (let i = 0; i < clients; i++) {
    const base = { ...request, waitMs: longWait };
    waiting.push(queue.acquire({ ...base, client: "blocked" + String(i), priority: 3 }));
    waiting.push(queue.acquire({ ...base, client: "low" + String(i), priority: 1 }));
  }
  reads.clear();
  scheduler.wake();
  await Bun.sleep(0);
  const total = [...reads.values()].reduce((sum, n) => sum + n, 0);
  expect([...reads.keys()].every((client) => client.startsWith("blocked"))).toBe(true);
  expect(reads.size).toBe(clients);
  expect(total).toBeLessThanOrEqual(clients);
  scheduler.advance(longWait);
  for (const result of await Promise.all(waiting)) expect(result).toEqual({ reason: "LoadHigh" });
});

// Kills: moving the default queue bounds off 64 queued acquires per client or 1024 per node.
test("by default a client may queue 64 acquires and the node 1024", async () => {
  const { queue, scheduler } = setup();
  const waiting: Promise<AdmissionResult>[] = [];
  for (let client = 0; client < 16; client++) {
    for (let n = 0; n < 64; n++)
      waiting.push(queue.acquire({ ...request, client: `c${String(client)}` }));
  }
  const overClient = queue.acquire({ ...request, client: "c0" });
  const overNode = queue.acquire({ ...request, client: "late" });
  scheduler.advance(request.waitMs);
  expect(await overClient).toEqual({ kind: "queue-full", scope: "client" });
  expect(await overNode).toEqual({ kind: "queue-full", scope: "node" });
  for (const result of await Promise.all(waiting)) expect(result).toEqual({ reason: "LoadHigh" });
});

// Kills: counting a queued acquire against its own client's bound each time it is re-evaluated.
test("a queued acquire at its client's bound stays queued when it is re-evaluated", async () => {
  const { queue, state, scheduler } = setup({ maxPending: 1, maxPendingPerClient: 1 });
  const queued = queue.acquire({ ...request, waitMs: longWait });
  scheduler.wake();
  await Bun.sleep(0);
  state.load = 0;
  scheduler.wake();
  expect(await queued).toMatchObject({ kind: "granted" });
});

// Kills: evaluating the higher-priority check before the slot check, so a full pool still reads every queued client's lease count.
test("a full pool refuses without reading queued clients' lease counts", async () => {
  const reads: string[] = [];
  const slots = { used: 0 };
  const { queue, state, scheduler } = setup({
    activeLeaseCount: (client) => {
      reads.push(client);
      return 0;
    },
    snapshot: () => ({
      pool: { memGiB: 10, usedGiB: 0, cpuQuotaPct: 100, slots: { used: slots.used, total: 1 } },
      grantedCpuPct: 0,
      unmeasuredCommitmentsGiB: 0,
    }),
  });
  const high = queue.acquire({ ...request, client: "high", priority: 3, waitMs: longWait });
  state.load = 0;
  slots.used = 1;
  reads.length = 0;
  const low = await queue.acquire({ ...request, client: "low", priority: 1, waitMs: 0 });
  expect(low).toEqual({ reason: "ConcurrencyCap" });
  expect(reads).not.toContain("high");
  scheduler.advance(longWait);
  expect(await high).toEqual({ reason: "ConcurrencyCap" });
});
