import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { acquire, setup, stream } from "./control-fixtures.js";

type Setup = ReturnType<typeof setup>;
type Streams = Setup["plane"]["events"];

const tooMany = {
  ok: false,
  error: { code: "TOO_MANY_REQUESTS", message: "Too many event streams" },
} as const;

function open(
  f: Setup,
  signal: AbortSignal = new AbortController().signal,
  overrides: Parameters<Setup["auth"]>[1] = {},
): ReturnType<Streams> {
  return f.plane.events({ ...f.auth({}, overrides), signal });
}

// Kills: no per-client stream cap, a cap shared across clients, or a slot that survives abort.
test("a client holds at most maxStreamsPerClient streams and abort frees a slot", async () => {
  await using f = setup(({ deps }) => {
    deps.maxStreamsPerClient = 2;
  });
  const aborting = new AbortController();
  expect((await open(f, aborting.signal)).ok).toBe(true);
  expect((await open(f)).ok).toBe(true);
  expect(await open(f)).toEqual(tooMany);
  expect((await open(f, undefined, { client: "other" })).ok).toBe(true);
  aborting.abort();
  expect((await open(f)).ok).toBe(true);
  expect(await open(f)).toEqual(tooMany);
});

// Kills: taking a slot for an already-aborted signal and never releasing it, because the abort listener cannot fire.
test("a stream opened with an aborted signal does not hold a slot", async () => {
  await using f = setup(({ deps }) => {
    deps.maxStreamsPerClient = 1;
  });
  const aborted = AbortSignal.abort();
  const streams: AsyncIterable<unknown>[] = [];
  for (let index = 0; index < 3; index++) {
    const result = await open(f, aborted);
    if (!result.ok) throw new Error("Expected a stream");
    streams.push(result.data);
  }
  expect((await open(f)).ok).toBe(true);
  expect(await open(f)).toEqual(tooMany);
  for (const stream of streams) {
    expect(await stream[Symbol.asyncIterator]().next()).toEqual({
      done: true,
      value: undefined,
    });
  }
});

// Kills: a release that runs twice and frees a slot held by a live stream, or counts shared across clients.
test("releasing one client's stream twice neither frees another slot nor touches another client", async () => {
  await using f = setup(({ deps }) => {
    deps.maxStreamsPerClient = 2;
  });
  const aborting = new AbortController();
  const first = await open(f, aborting.signal);
  if (!first.ok) throw new Error("Expected a stream");
  expect((await open(f)).ok).toBe(true);
  expect((await open(f, undefined, { client: "other" })).ok).toBe(true);
  expect((await open(f, undefined, { client: "other" })).ok).toBe(true);
  aborting.abort();
  expect(await first.data[Symbol.asyncIterator]().next()).toEqual({
    done: true,
    value: undefined,
  });
  expect((await open(f)).ok).toBe(true);
  expect(await open(f)).toEqual(tooMany);
  expect(await open(f, undefined, { client: "other" })).toEqual(tooMany);
});

// Kills: leaving the slot held after the stream ends on its own, so a client could never reconnect.
test("a stream that ends at credential expiry frees its slot", async () => {
  await using f = setup(({ deps }) => {
    deps.maxStreamsPerClient = 1;
  });
  const result = await open(f, undefined, { exp: 101 });
  if (!result.ok) throw new Error("Expected a stream");
  expect(await open(f)).toEqual(tooMany);
  const events = result.data[Symbol.asyncIterator]();
  f.state.now = 101;
  expect(await events.next()).toEqual({ done: true, value: undefined });
  expect((await open(f)).ok).toBe(true);
});

// Kills: holding the slot of a stream that is never pulled or aborted past its own deadline.
test("an unpulled stream gives its slot back at its deadline", async () => {
  await using f = setup(({ deps }) => {
    deps.maxStreamsPerClient = 1;
  });
  expect((await open(f, undefined, { exp: 101 })).ok).toBe(true);
  expect(await open(f)).toEqual(tooMany);
  await Bun.sleep(1_200);
  expect((await open(f)).ok).toBe(true);
});

// Kills: dropping the default cap, or a default that does not hold eight streams per client.
test("the default cap is eight streams per client", async () => {
  await using f = setup();
  for (let index = 0; index < 8; index++) expect((await open(f)).ok).toBe(true);
  expect(await open(f)).toEqual(tooMany);
});

// Kills: accepting a zero or fractional cap that would refuse or never refuse every stream.
test("a non-positive or fractional cap is rejected at construction", () => {
  for (const value of [0, -1, 1.5]) {
    expect(() =>
      setup(({ deps }) => {
        deps.maxStreamsPerClient = value;
      }),
    ).toThrow(TypeError);
  }
});

// Kills: replaying a whole backlog in one turn of the event loop to a consumer that is always ready.
test("a long replay gives other work event loop turns and keeps every event", async () => {
  const count = 2_000;
  await using f = setup(({ deps }) => {
    deps.eventPageSize = 64;
  });
  const live = await stream(f);
  await acquire(f);
  const first = (await live.next()).value;
  await live.return?.();
  using db = new Database(f.path);
  db.run(
    `WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < ?)
     INSERT INTO events (leaseId, client, kind, atS, expiresAtS, cursor)
     SELECT leaseId, client, 'renew', atS, expiresAtS, 'e_copy' || n
     FROM copies CROSS JOIN (SELECT * FROM events WHERE kind = 'acquire') ORDER BY n`,
    [count],
  );
  const replay = await stream(f, { lastEventId: first?.id });
  let turns = 0;
  let running = true;
  const turn = (): void => {
    turns += 1;
    if (running) setImmediate(turn);
  };
  setImmediate(turn);
  const ids: (string | undefined)[] = [];
  while (ids.length < count) ids.push((await replay.next()).value?.id);
  running = false;
  await replay.return?.();
  expect(ids).toEqual(Array.from({ length: count }, (_, index) => `e_copy${String(index + 1)}`));
  expect(turns).toBeGreaterThanOrEqual(5);
});
