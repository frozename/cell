import { SandboxEventSchema } from "@cell/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { acquire, acquireInput, data, setup, stream } from "./control-fixtures.js";

// Kills: inclusive replay, a replay-to-live gap, numeric or cross-client cursors, or leaking bookkeeping events.
test("replay is strictly after an opaque cursor and continues live in order", async () => {
  await using f = setup();
  const initial = await stream(f);
  const first = await acquire(f, { ...acquireInput, ttlS: 10 });
  const original = (await initial.next()).value;
  if (original === undefined) throw new Error("Expected acquire event");
  expect(original.id).toMatch(/^e_[0-9a-f]{32}$/);
  expect(original.data).toMatchObject({ id: original.id, type: "acquire", leaseId: first.leaseId });
  await initial.return?.();
  f.state.now++;
  data(await f.plane.renew(f.auth({ leaseId: first.leaseId, ttlS: 10 })));
  const replay = await stream(f, { lastEventId: original.id });
  data(await f.plane.release(f.auth({ leaseId: first.leaseId })));
  const second = await acquire(f, { ...acquireInput, ttlS: 1 });
  f.state.now++;
  await f.plane.sweep();
  const events = [];
  for (const _ of [1, 2, 3, 4]) {
    const item = (await replay.next()).value;
    if (item === undefined) throw new Error("Missing event");
    expect(item.id).toBe(item.data.id);
    events.push(SandboxEventSchema.parse(item.data));
  }
  expect(events).toMatchObject([
    { type: "renew", leaseId: first.leaseId },
    { type: "release", leaseId: first.leaseId },
    { type: "acquire", leaseId: second.leaseId },
    { type: "expire", leaseId: second.leaseId },
  ]);
  expect(f.terminated).toEqual([
    [first.leaseId, "released"],
    [second.leaseId, "expired"],
  ]);
  await replay.return?.();
  for (const cursor of [original.id, "not_a_cursor"]) {
    expect(
      await f.plane.events({
        ...f.auth({ lastEventId: cursor }, { client: "other" }),
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ ok: false, error: { code: "BAD_REQUEST" } });
  }
});

// Kills: beginning no-cursor subscriptions at row zero or waiting to capture the tail until the first pull.
test("no cursor starts at establishment, even before the consumer pulls", async () => {
  await using f = setup();
  const first = await acquire(f);
  const tail = await stream(f);
  data(await f.plane.release(f.auth({ leaseId: first.leaseId })));
  expect((await tail.next()).value).toMatchObject({ data: { type: "release" } });
  using db = new Database(f.path);
  const internal = db
    .query<{ cursor: string }, []>("SELECT cursor FROM events WHERE kind = 'cleaned'")
    .get();
  expect(
    await f.plane.events({
      ...f.auth({ lastEventId: internal?.cursor }),
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ error: { code: "BAD_REQUEST" } });
  await tail.return?.();
});

// Kills: prefetching pages ahead of demand, or reading a full backlog at establishment or per pull.
test("a stalled consumer does not read the next page", async () => {
  await using f = setup();
  const tail = await stream(f);
  const first = await acquire(f, { ...acquireInput, ttlS: 5 });
  data(await f.plane.renew(f.auth({ leaseId: first.leaseId, ttlS: 30 })));
  using db = new Database(f.path);
  db.run("UPDATE events SET kind = 'broken' WHERE kind = 'renew'");
  expect((await tail.next()).value).toMatchObject({ data: { type: "acquire" } });
  db.run("UPDATE events SET kind = 'renew' WHERE kind = 'broken'");
  expect((await tail.next()).value).toMatchObject({ data: { type: "renew" } });
  await tail.return?.();
});

// Kills: continuing to emit a buffered event after credential expiry or leaving an aborted empty stream pending.
test("credential expiry and abort return normally", async () => {
  await using f = setup();
  const abort = new AbortController();
  const expiring = data(
    await f.plane.events({
      ...f.auth({}, { exp: 101 }),
      signal: abort.signal,
    }),
  )[Symbol.asyncIterator]();
  await acquire(f);
  f.state.now = 101;
  expect(await expiring.next()).toEqual({ done: true, value: undefined });
  const live = await stream(f, {}, abort.signal);
  const next = live.next();
  abort.abort();
  expect(await next).toEqual({ done: true, value: undefined });
});

// Kills: relying solely on polling to find a committed event, or letting a waiting pull survive close.
test("an idle live pull wakes on committed events and close", async () => {
  await using f = setup(({ deps }) => {
    deps.pollMs = 60_000;
  });
  const tail = await stream(f);
  const next = tail.next();
  const lease = await acquire(f);
  expect((await next).value).toMatchObject({ data: { type: "acquire", leaseId: lease.leaseId } });
  const waiting = tail.next();
  await f.plane.close();
  expect(await waiting).toEqual({ done: true, value: undefined });
});

// Kills: deleting the per-row liveness check while delivering a buffered event page.
test("expiry stops a buffered page after its first event", async () => {
  await using f = setup(({ deps }) => {
    deps.eventPageSize = 2;
  });
  const events = data(
    await f.plane.events({
      ...f.auth({}, { exp: 101 }),
      signal: new AbortController().signal,
    }),
  )[Symbol.asyncIterator]();
  const { leaseId } = await acquire(f, { ...acquireInput, ttlS: 5 });
  data(await f.plane.renew(f.auth({ leaseId, ttlS: 30 })));
  expect((await events.next()).value).toMatchObject({ data: { type: "acquire", leaseId } });
  f.state.now = 101;
  expect(await events.next()).toEqual({ done: true, value: undefined });
});
