import { expect, test } from "bun:test";

import type { AdmissionQueue, AdmissionResult } from "../src/admission.js";

import { request, Scheduler, setup } from "./admission-fixtures.js";

const longWait = 30_000;
const pollMs = 250;

class PollingScheduler extends Scheduler {
  wakes = 0;
  readonly every: number;
  constructor(every = pollMs) {
    super();
    this.every = every;
  }
  override wait(ms: number): Promise<void> {
    return super.wait(Math.min(ms, this.every));
  }
  override wake(): void {
    this.wakes++;
    super.wake();
  }
}

async function settle(): Promise<void> {
  await Bun.sleep(0);
}

// Kills: a poll memo that is per waiter or per microtask, so timer-driven waiters each rescan every blocked client.
test("timer-driven waiters share one lease-count reading per blocked client", async () => {
  const clients = 20;
  const reads = new Map<string, number>();
  const scheduler = new PollingScheduler();
  const { queue } = setup({
    scheduler,
    activeLeaseCount: (client) => {
      reads.set(client, (reads.get(client) ?? 0) + 1);
      return client.startsWith("blocked") ? 1 : 0;
    },
  });
  const waiting: Promise<AdmissionResult>[] = [];
  for (let i = 0; i < clients; i++) {
    const base = { ...request, waitMs: longWait };
    scheduler.advance(2 * i);
    waiting.push(queue.acquire({ ...base, client: "blocked" + String(i), priority: 3 }));
    scheduler.advance(2 * i + 1);
    waiting.push(queue.acquire({ ...base, client: "low" + String(i), priority: 1 }));
  }
  reads.clear();
  for (let tick = 0; tick < 2 * clients; tick++) {
    scheduler.advance(pollMs + tick);
    await settle();
  }
  const total = [...reads.values()].reduce((sum, n) => sum + n, 0);
  expect(total).toBeLessThanOrEqual(clients);
  scheduler.advance(2 * longWait);
  for (const result of await Promise.all(waiting)) expect(result).toEqual({ reason: "LoadHigh" });
});

type Race = {
  order: string[];
  queue: AdmissionQueue;
  release: () => void;
  finish: () => Promise<void>;
};

async function lowQueuedBehindBlockedHigh(
  every = pollMs,
): Promise<{ race: Race; scheduler: PollingScheduler }> {
  const active = { hi: 1 };
  const scheduler = new PollingScheduler(every);
  const { queue, state } = setup({
    scheduler,
    activeLeaseCount: (client) => (client === "hi" ? active.hi : 0),
  });
  const order: string[] = [];
  const base = { ...request, waitMs: longWait };
  const low = queue.acquire({ ...base, client: "low", priority: 1 });
  const hi = queue.acquire({ ...base, client: "hi", priority: 3 });
  void low.then(() => order.push("low"));
  void hi.then(() => order.push("hi"));
  scheduler.advance(every);
  await settle();
  return {
    scheduler,
    race: {
      order,
      queue,
      release: (): void => {
        active.hi = 0;
        state.load = 0;
      },
      finish: async (): Promise<void> => {
        scheduler.advance(2 * longWait);
        await Promise.all([low, hi]);
      },
    },
  };
}

// Kills: serving a stale "client is at its limit" reading after a wake, which grants a lower priority ahead of it.
test("a wake discards the shared reading so a released client regains its priority", async () => {
  const { race } = await lowQueuedBehindBlockedHigh();
  race.release();
  race.queue.wake();
  await settle();
  expect(race.order).toEqual(["hi", "low"]);
  await race.finish();
});

// Kills: a shared reading with no expiry, so a count that changed without a wake is never read again.
test("a shared reading expires with scheduler time", async () => {
  const { scheduler, race } = await lowQueuedBehindBlockedHigh();
  race.release();
  scheduler.advance(2 * pollMs);
  await settle();
  expect(race.order).toEqual(["hi", "low"]);
  await race.finish();
});

// Kills: letting a fresh direct acquire read a shared reading that a queued waiter's poll built.
test("a fresh acquire ignores a shared reading and sees a client that became eligible", async () => {
  const { scheduler, race } = await lowQueuedBehindBlockedHigh();
  race.release();
  const wakes = scheduler.wakes;
  const fresh = await race.queue.acquire({ ...request, client: "other", priority: 1, waitMs: 0 });
  expect(fresh).toEqual({ reason: "ConcurrencyCap" });
  expect(scheduler.wakes).toBe(wakes);
  scheduler.advance(2 * pollMs);
  await settle();
  expect(race.order).toEqual(["hi", "low"]);
  await race.finish();
});

// Kills: letting a queued poll grant on a cached "client is at its limit" reading after the lease count dropped without a wake, inside the reading's lifetime.
test("a queued grant confirms a cached negative so a client regaining eligibility keeps priority", async () => {
  const { scheduler, race } = await lowQueuedBehindBlockedHigh(50);
  race.release();
  scheduler.advance(100);
  await settle();
  expect(race.order).toEqual(["hi", "low"]);
  await race.finish();
});

// Kills: a confirmation that re-reads every higher-priority client on every poll instead of only before a grant.
test("a poll that cannot grant never re-reads a cached negative", async () => {
  const reads = new Map<string, number>();
  const scheduler = new PollingScheduler(50);
  const { queue } = setup({
    scheduler,
    activeLeaseCount: (client) => {
      reads.set(client, (reads.get(client) ?? 0) + 1);
      return client === "hi" ? 1 : 0;
    },
  });
  const base = { ...request, waitMs: longWait };
  const waiting = [
    queue.acquire({ ...base, client: "hi", priority: 3 }),
    ...[0, 1, 2, 3].map((i) => queue.acquire({ ...base, client: "low" + String(i), priority: 1 })),
  ];
  reads.clear();
  scheduler.advance(50);
  await settle();
  expect(reads.get("hi")).toBe(1);
  scheduler.advance(2 * longWait);
  await Promise.all(waiting);
});

// Kills: discarding the shared readings, or re-reading every higher-priority client per waiter, when a batch of lower-priority waiters expires together.
test("a batch of expiring waiters reads each blocked client once", async () => {
  const highs = 5;
  const lows = 10;
  const reads = new Map<string, number>();
  const scheduler = new PollingScheduler();
  const { queue } = setup({
    scheduler,
    activeLeaseCount: (client) => {
      reads.set(client, (reads.get(client) ?? 0) + 1);
      return client.startsWith("hi") ? 1 : 0;
    },
  });
  const waiting: Promise<AdmissionResult>[] = [];
  for (let i = 0; i < highs; i++) {
    waiting.push(
      queue.acquire({ ...request, waitMs: 2 * longWait, client: "hi" + String(i), priority: 3 }),
    );
  }
  const lowResults: Promise<AdmissionResult>[] = [];
  for (let i = 0; i < lows; i++) {
    lowResults.push(
      queue.acquire({ ...request, waitMs: 1000, client: "low" + String(i), priority: 1 }),
    );
  }
  reads.clear();
  scheduler.advance(1000);
  await settle();
  const total = [...reads.values()].reduce((sum, n) => sum + n, 0);
  expect(total).toBeLessThanOrEqual(highs);
  for (const result of await Promise.all(lowResults))
    expect(result).toEqual({ reason: "LoadHigh" });
  scheduler.advance(4 * longWait);
  await Promise.all(waiting);
});

// Kills: waking queued waiters or discarding their shared readings for an acquire that was refused without ever queueing.
test("a refusal that never queued leaves waiters and their readings alone", async () => {
  const reads = { hi: 0 };
  const scheduler = new PollingScheduler(50);
  const { queue } = setup({
    scheduler,
    activeLeaseCount: (client) => {
      if (client === "hi") reads.hi++;
      return client === "hi" ? 1 : 0;
    },
  });
  const base = { ...request, waitMs: longWait };
  const waiting = [
    queue.acquire({ ...base, client: "hi", priority: 3 }),
    queue.acquire({ ...base, client: "low", priority: 1 }),
  ];
  scheduler.advance(50);
  await settle();
  const wakes = scheduler.wakes;
  const refused = await queue.acquire({ ...request, client: "other", priority: 1, waitMs: 0 });
  expect(refused).toEqual({ reason: "LoadHigh" });
  expect(scheduler.wakes).toBe(wakes);
  const afterRefusal = reads.hi;
  scheduler.advance(100);
  await settle();
  expect(reads.hi).toBe(afterRefusal);
  scheduler.advance(4 * longWait);
  await Promise.all(waiting);
});

// Kills: keeping a shared "client is eligible" reading after that client took a lease, which holds lower priorities back until it expires.
test("a grant discards shared readings so a client that took its lease stops blocking", async () => {
  const scheduler = new PollingScheduler(50);
  const { queue, state } = setup({
    scheduler,
    activeLeaseCount: (client) => (client === "hi" && state.commits > 0 ? 1 : 0),
  });
  const order: string[] = [];
  const base = { ...request, waitMs: longWait };
  const low = queue.acquire({ ...base, client: "low", priority: 1 });
  const hi = queue.acquire({ ...base, client: "hi", priority: 3 });
  void low.then(() => order.push("low"));
  void hi.then(() => order.push("hi"));
  scheduler.advance(50);
  await settle();
  state.load = 0;
  scheduler.advance(100);
  await settle();
  expect(order).toEqual(["hi", "low"]);
  scheduler.advance(2 * longWait);
  await Promise.all([low, hi]);
});
