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

const fastPoll = 50;

type StaleEligible = {
  scheduler: PollingScheduler;
  queue: AdmissionQueue;
  state: ReturnType<typeof setup>["state"];
  reads: number[];
  waiting: Promise<AdmissionResult>[];
};

async function staleEligibleHigh(): Promise<StaleEligible> {
  const scheduler = new PollingScheduler(fastPoll);
  const reads: number[] = [];
  let active = 0;
  const { queue, state } = setup({
    scheduler,
    activeLeaseCount: (client): number => {
      if (client !== "hi") return 0;
      reads.push(active);
      return active;
    },
  });
  const base = { ...request, waitMs: longWait };
  const waiting = [
    queue.acquire({ ...base, client: "low", priority: 1 }),
    queue.acquire({ ...base, client: "hi", priority: 3 }),
  ];
  scheduler.advance(fastPoll);
  await settle();
  expect(reads).toEqual([0]);
  active = 1;
  return { scheduler, queue, state, reads, waiting };
}

// Kills: keeping a stale eligible reading on wake, which blocks a grant without reaching confirmation.
test("a wake rereads a now-capped higher-priority client without advancing time", async (): Promise<void> => {
  const { scheduler, queue, state, reads, waiting } = await staleEligibleHigh();
  state.load = 0;
  queue.wake();
  await settle();
  expect(reads).toEqual([0, 1, 1, 1]);
  expect(state.commits).toBe(1);
  scheduler.advance(2 * longWait);
  await Promise.all(waiting);
});

// Kills: keeping an eligible reading past its TTL, so the poll still blocks on a now-capped client.
test("a shared eligible reading expires with scheduler time", async (): Promise<void> => {
  const { scheduler, state, reads, waiting } = await staleEligibleHigh();
  scheduler.advance(2 * fastPoll);
  await settle();
  expect(reads).toEqual([0]);
  expect(scheduler.wakes).toBe(0);
  state.load = 0;
  scheduler.advance(3 * fastPoll);
  await settle();
  expect(reads).toEqual([0, 1, 1, 1]);
  expect(state.commits).toBe(1);
  scheduler.advance(2 * longWait);
  await Promise.all(waiting);
});

// Kills: letting a fresh direct acquire reuse a queued poll's stale eligible reading.
test("a fresh acquire rereads a now-capped higher-priority client", async (): Promise<void> => {
  const { scheduler, queue, reads, waiting } = await staleEligibleHigh();
  const fresh = await queue.acquire({ ...request, client: "other", priority: 1, waitMs: 0 });
  expect(reads).toEqual([0, 1]);
  expect(fresh).toEqual({ reason: "LoadHigh" });
  expect(scheduler.wakes).toBe(0);
  scheduler.advance(2 * longWait);
  await Promise.all(waiting);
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
  const highResults: Promise<AdmissionResult>[] = [];
  const settledHighs: string[] = [];
  for (let i = 0; i < highs; i++) {
    const client = "hi" + String(i);
    const result = queue.acquire({ ...request, waitMs: longWait, client, priority: 3 });
    void result.then(() => settledHighs.push(client));
    highResults.push(result);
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
  for (const result of await Promise.all(lowResults))
    expect(result).toEqual({ reason: "LoadHigh" });
  expect(settledHighs).toEqual([]);
  for (let i = 0; i < highs; i++) expect(reads.get("hi" + String(i))).toBe(1);
  expect(reads.size).toBe(highs);
  scheduler.advance(2 * longWait);
  for (const result of await Promise.all(highResults))
    expect(result).toEqual({ reason: "LoadHigh" });
});

// Kills: leaving the queue without a grant (a timeout) without waking waiters, so a lower priority held back by the departed entry sleeps until its own deadline.
test("a queued acquire that times out wakes the waiters it was holding back", async () => {
  const { queue, scheduler, state } = setup();
  const high = queue.acquire({ ...request, client: "hi", priority: 3, waitMs: 1000 });
  const low = queue.acquire({ ...request, client: "low", priority: 1, waitMs: longWait });
  const lowSettled: AdmissionResult[] = [];
  void low.then((result) => lowSettled.push(result));
  state.load = 0;
  scheduler.advance(999);
  await settle();
  expect(lowSettled).toEqual([]);
  expect(state.commits).toBe(0);
  scheduler.advance(1000);
  await settle();
  expect(await high).toEqual({ kind: "failed", failure: "deadline" });
  expect(lowSettled).toHaveLength(1);
  expect(lowSettled[0]).toMatchObject({ kind: "granted" });
  expect(state.commits).toBe(1);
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

// Kills: keeping a shared eligible reading after a grant, or failing to wake when a queued acquire expires without a grant.
test("a grant clears shared readings and a queued refusal wakes the queue", async (): Promise<void> => {
  const scheduler = new PollingScheduler(fastPoll);
  let readEligibleHigh = false;
  const { queue, state } = setup({
    scheduler,
    activeLeaseCount: (client): number => {
      if (client !== "hi") return 0;
      if (state.commits > 0) return 1;
      readEligibleHigh = true;
      return 0;
    },
  });
  const settled: { waiter: string; result: AdmissionResult }[] = [];
  const base = { ...request, waitMs: longWait };
  const low = queue.acquire({ ...base, client: "low", priority: 1 });
  const highRequest = { ...base, client: "hi", priority: 3 };
  const hi = queue.acquire(highRequest);
  const secondHi = queue.acquire(highRequest);
  void low.then((result): void => {
    settled.push({ waiter: "low", result });
  });
  void hi.then((result): void => {
    settled.push({ waiter: "hi", result });
  });
  void secondHi.then((result): void => {
    settled.push({ waiter: "secondHi", result });
  });

  scheduler.advance(fastPoll);
  await settle();
  expect(readEligibleHigh).toBe(true);
  expect(settled).toHaveLength(0);

  state.load = 0;
  // The cached eligible reading is still live at the next tick unless the grant invalidates it.
  scheduler.advance(2 * fastPoll);
  await settle();
  expect(settled).toMatchObject([
    { waiter: "hi", result: { kind: "granted" } },
    { waiter: "low", result: { kind: "granted" } },
  ]);

  scheduler.advance(longWait - 1);
  await settle();
  expect(settled).toHaveLength(2);
  const wakes = scheduler.wakes;
  scheduler.advance(longWait);
  await settle();
  expect(settled[2]).toEqual({ waiter: "secondHi", result: { reason: "ClientQuotaExceeded" } });
  expect(scheduler.wakes).toBe(wakes + 1);
});

// Kills: keeping the shared readings after a fresh confirmation disagreed, so every later waiter in the window confirms again.
test("a disagreeing confirmation drops the memo so later waiters do not each confirm again", async () => {
  const active = { hi: 1 };
  const reads: string[] = [];
  const scheduler = new PollingScheduler(50);
  const { queue, state } = setup({
    scheduler,
    activeLeaseCount: (client) => {
      reads.push(client);
      return client === "hi" ? active.hi : 0;
    },
  });
  const base = { ...request, waitMs: longWait };
  const order: string[] = [];
  const waiting = [0, 1, 2, 3].map(async (i) => {
    const result = await queue.acquire({ ...base, client: "low" + String(i), priority: 1 });
    order.push("low");
    return result;
  });
  const hi = queue.acquire({ ...base, client: "hi", priority: 3 }).then((result) => {
    order.push("hi");
    return result;
  });
  scheduler.advance(50);
  await settle();
  active.hi = 0;
  state.load = 0;
  reads.length = 0;
  scheduler.advance(100);
  await settle();
  // One confirmation, one fresh shared reading, and hi's own admission and confirmation.
  expect(order[0]).toBe("hi");
  expect(reads.filter((client) => client === "hi").length).toBeLessThanOrEqual(4);
  scheduler.advance(2 * longWait);
  await Promise.all([...waiting, hi]);
});
