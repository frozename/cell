import { TupleLocks } from "@cell/executor";
import { expect, test } from "bun:test";

const tuple = { client: "client-a", namespace: "a".repeat(64), cacheKey: "b".repeat(64) };
const signal = new AbortController().signal;

// Kills: serializing readers or admitting a writer before all active readers release.
test("readers share a tuple, but a writer waits for both", async () => {
  const locks = new TupleLocks();
  const releaseA = await locks.shared(tuple, signal);
  const releaseB = await locks.shared(tuple, signal);
  let active = false;
  const writer = locks.exclusive(tuple, signal).then((release) => {
    active = true;
    return release;
  });
  await Promise.resolve();
  expect(active).toBe(false);
  releaseA();
  await Promise.resolve();
  expect(active).toBe(false);
  releaseB();
  const releaseWriter = await writer;
  releaseWriter();
  expect(active).toBe(true);
});

// Kills: counting a repeated release against another reader on the same tuple.
test("releasing one reader twice cannot admit a writer while another reader holds", async () => {
  const locks = new TupleLocks();
  const releaseA = await locks.shared(tuple, signal);
  const releaseB = await locks.shared(tuple, signal);
  let active = false;
  const writer = locks.exclusive(tuple, signal).then((release) => {
    active = true;
    return release;
  });
  releaseA();
  releaseA();
  await Promise.resolve();
  expect(active).toBe(false);
  releaseB();
  const releaseWriter = await writer;
  expect(active).toBe(true);
  releaseWriter();
});

// Kills: keeping an idle tuple's lock state after the last holder releases.
test("state is retained only while a tuple has a holder or a waiter", async () => {
  const locks = new TupleLocks();
  const releaseReader = await locks.shared(tuple, signal);
  const writer = locks.exclusive(tuple, signal);
  expect(locks.activeTupleCount).toBe(1);
  releaseReader();
  const releaseWriter = await writer;
  expect(locks.activeTupleCount).toBe(1);
  releaseWriter();
  expect(locks.activeTupleCount).toBe(0);
});

// Kills: letting readers bypass a waiting writer, or admitting readers while a writer holds.
test("a waiting writer blocks later readers until the writer releases", async () => {
  const locks = new TupleLocks();
  const releaseReader = await locks.shared(tuple, signal);
  const order: string[] = [];
  const writer = locks.exclusive(tuple, signal).then((release) => {
    order.push("writer");
    return release;
  });
  const reader = locks.shared(tuple, signal).then((release) => {
    order.push("reader");
    release();
  });
  await Promise.resolve();
  expect(order).toEqual([]);
  releaseReader();
  const releaseWriter = await writer;
  expect(order).toEqual(["writer"]);
  releaseWriter();
  await reader;
  expect(order).toEqual(["writer", "reader"]);
});

// Kills: removing the first waiter on abort or reordering the surviving writer and reader.
test("aborting a middle writer preserves the order of both neighbors", async () => {
  const locks = new TupleLocks();
  const abort = new AbortController();
  const releaseShared = await locks.shared(tuple, signal);
  const order: string[] = [];
  const first = locks.exclusive(tuple, signal).then((release) => {
    order.push("writer");
    return release;
  });
  const middle = locks.exclusive(tuple, abort.signal);
  const last = locks.shared(tuple, signal).then((release) => {
    order.push("reader");
    release();
  });

  const reason = new Error("preempted");
  abort.abort(reason);
  const cancellation: unknown = await middle.catch((error: unknown) => error);
  expect(cancellation).toBe(reason);
  expect(order).toEqual([]);

  releaseShared();
  await Bun.sleep(0);
  expect(order).toEqual(["writer"]);
  const releaseWriter = await first;
  releaseWriter();
  await Bun.sleep(0);
  expect(order).toEqual(["writer", "reader"]);
  await last;
  expect(locks.activeTupleCount).toBe(0);
});

// Kills: granting an aborted writer later, retaining its queue position, or dropping the active reader.
test("aborting the last waiting writer admits readers without losing the active reader", async () => {
  const locks = new TupleLocks();
  const abort = new AbortController();
  const releaseReader = await locks.shared(tuple, signal);
  const cancelled = locks.exclusive(tuple, abort.signal);
  const nextReader = locks.shared(tuple, signal);
  abort.abort("preempted");
  const cancellation: unknown = await cancelled.catch((error: unknown) => error);
  expect(cancellation).toMatchObject({ message: "preempted" });
  const releaseNext = await nextReader;
  releaseNext();
  let acquired = false;
  const nextWriter = locks.exclusive(tuple, signal).then((release) => {
    acquired = true;
    release();
  });
  await Promise.resolve();
  expect(acquired).toBe(false);
  releaseReader();
  await nextWriter;
  expect(acquired).toBe(true);
});

// Kills: ignoring abort on shared requests or rejecting only after the holder releases.
test("aborted shared waiters reject while a writer holds the lock", async () => {
  const locks = new TupleLocks();
  const release = await locks.exclusive(tuple, signal);
  const abort = new AbortController();
  const cancelled = locks.shared(tuple, abort.signal);
  abort.abort("lease_invalid");
  const cancellation: unknown = await cancelled.catch((error: unknown) => error);
  const alreadyAborted: unknown = await locks
    .shared(tuple, abort.signal)
    .catch((error: unknown) => error);
  expect(cancellation).toMatchObject({ message: "lease_invalid" });
  expect(alreadyAborted).toMatchObject({ message: "lease_invalid" });
  release();
  const releaseNext = await locks.exclusive(tuple, signal);
  releaseNext();
});

// Kills: keying locks only by cache key, namespace or client.
test("each component independently scopes a tuple lock", async () => {
  const locks = new TupleLocks();
  const release = await locks.exclusive(tuple, signal);
  const releaseClient = await locks.exclusive({ ...tuple, client: "client-b" }, signal);
  const releaseNamespace = await locks.exclusive({ ...tuple, namespace: "c".repeat(64) }, signal);
  const releaseKey = await locks.exclusive({ ...tuple, cacheKey: "d".repeat(64) }, signal);
  releaseClient();
  releaseNamespace();
  releaseKey();
  expect(release).toBeFunction();
  release();
});
