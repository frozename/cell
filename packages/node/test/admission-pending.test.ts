import { expect, test } from "bun:test";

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
