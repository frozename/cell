import { expect, test } from "bun:test";

import { createEventSlots, createEventWake } from "../src/control-plane/events.js";
import { acquire, data, setup, stream } from "./control-fixtures.js";

const finished = { done: true, value: undefined } as const;
// Above the 32-bit timer limit: an unclamped timer fires almost at once instead of waiting.
const beyondTimerLimit = [2 ** 40, Infinity];

async function settles(pending: Promise<void>, ms = 30): Promise<boolean> {
  return await Promise.race([pending.then(() => true), Bun.sleep(ms).then(() => false)]);
}

function live(): AbortController {
  return new AbortController();
}

// Kills: skipping the aborted check so a pre-aborted signal leaks its slot, or a release without a held guard that frees a live stream's slot.
test("a pre-aborted take holds no slot and repeated releases leave live slots alone", () => {
  const slots = createEventSlots(2);
  const first = live();
  const releaseFirst = slots.take("a", first.signal, 60_000);
  expect(releaseFirst).toBeDefined();
  for (let index = 0; index < 3; index++) {
    const release = slots.take("a", AbortSignal.abort(), 60_000);
    expect(release).toBeDefined();
    release?.();
    release?.();
  }
  const second = live();
  const releaseSecond = slots.take("a", second.signal, 60_000);
  expect(releaseSecond).toBeDefined();
  expect(slots.take("a", live().signal, 60_000)).toBeUndefined();
  releaseFirst?.();
  releaseSecond?.();
  expect(slots.take("a", live().signal, 60_000)).toBeDefined();
});

// Kills: a deadline that overflows the timer limit and frees the slot of a stream that is still open.
test("a hold longer than the timer limit keeps its slot", async () => {
  for (const holdMs of beyondTimerLimit) {
    const slots = createEventSlots(1);
    const release = slots.take("a", live().signal, holdMs);
    expect(release).toBeDefined();
    await Bun.sleep(30);
    expect(slots.take("a", live().signal, 60_000)).toBeUndefined();
    release?.();
    expect(slots.take("a", live().signal, 60_000)).toBeDefined();
  }
});

// Kills: relying on a pull or an abort to free the slot of a stream whose deadline has already passed.
test("a hold that has already elapsed frees its slot without a pull", async () => {
  for (const holdMs of [0, -1_000]) {
    const slots = createEventSlots(1);
    expect(slots.take("a", live().signal, holdMs)).toBeDefined();
    await Bun.sleep(30);
    expect(slots.take("a", live().signal, 60_000)).toBeDefined();
  }
});

// Kills: waiting on a pre-aborted signal until its timeout, because the abort listener cannot fire.
test("a wait on a pre-aborted signal returns at once", async () => {
  const wake = createEventWake();
  expect(await settles(wake.wait(AbortSignal.abort(), 60_000))).toBe(true);
  expect(await settles(wake.wait(AbortSignal.abort(), Infinity))).toBe(true);
  wake.wake();
});

// Kills: a wait longer than the timer limit that overflows and returns early, or a wake or abort that does not end it.
test("a long wait stays pending until a wake or an abort ends it", async () => {
  const wake = createEventWake();
  for (const ms of beyondTimerLimit) {
    const woken = wake.wait(live().signal, ms);
    const aborting = live();
    const aborted = wake.wait(aborting.signal, ms);
    expect(await settles(woken)).toBe(false);
    expect(await settles(aborted)).toBe(false);
    aborting.abort();
    expect(await settles(aborted)).toBe(true);
    wake.wake();
    expect(await settles(woken)).toBe(true);
  }
});

// Kills: a wake that releases only the first waiter.
test("a wake releases every waiter", async () => {
  const wake = createEventWake();
  const waiters = [1, 2, 3].map(() => wake.wait(live().signal, 60_000));
  wake.wake();
  for (const waiter of waiters) expect(await settles(waiter)).toBe(true);
});

// Kills: a stream opened with an aborted signal that still replays its backlog.
test("a pre-aborted replay delivers nothing and leaves the backlog intact", async () => {
  await using f = setup();
  const watcher = await stream(f);
  const lease = await acquire(f);
  const original = (await watcher.next()).value;
  if (original === undefined) throw new Error("Expected acquire event");
  await watcher.return?.();
  data(await f.plane.release(f.auth({ leaseId: lease.leaseId })));
  const aborted = await stream(f, { lastEventId: original.id }, AbortSignal.abort());
  expect(await aborted.next()).toEqual(finished);
  const replay = await stream(f, { lastEventId: original.id });
  expect((await replay.next()).value).toMatchObject({ data: { type: "release" } });
  await replay.return?.();
});

// Kills: ignoring maxStreamS and holding an idle stream open until credential expiry.
test("an idle stream ends at maxStreamS while its credential is still valid", async () => {
  await using f = setup(({ deps }) => {
    deps.maxStreamS = 1;
    deps.maxStreamsPerClient = 1;
  });
  const events = await stream(f);
  expect(await events.next()).toEqual(finished);
  expect((await f.plane.events({ ...f.auth({}), signal: live().signal })).ok).toBe(true);
});
