import { expect, test } from "bun:test";

import type { AdmissionQueue, AdmissionResult } from "../src/admission.js";

import { request, Scheduler, setup } from "./admission-fixtures.js";

const longWait = 30_000;
const pollMs = 250;

class PollingScheduler extends Scheduler {
  override wait(ms: number): Promise<void> {
    return super.wait(Math.min(ms, pollMs));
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

async function lowQueuedBehindBlockedHigh(): Promise<{ race: Race; scheduler: Scheduler }> {
  const active = { hi: 1 };
  const scheduler = new PollingScheduler();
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
  scheduler.advance(pollMs);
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
  const { race } = await lowQueuedBehindBlockedHigh();
  race.release();
  const fresh = await race.queue.acquire({ ...request, client: "other", priority: 1, waitMs: 0 });
  expect(fresh).toEqual({ reason: "ConcurrencyCap" });
  await settle();
  expect(race.order).toEqual(["hi", "low"]);
  await race.finish();
});
