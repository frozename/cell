import { expect, spyOn, test } from "bun:test";

import type { ClientContentStore } from "../src/content-store.js";

import { nodeContentFiles } from "../src/content-files.js";
import { leaseContentStore } from "../src/content-lease.js";
import { blob, contentFixture } from "./content-fixture.js";

const alpha = blob("alpha");
const bravo = blob("bravo");

// Kills: an upload still in flight when the lease closes holding its blob after the close, so a
// record that finishes outside the busy window pins a dead lease's bytes until the next restart.
test("an ingest that outlives its lease leaves no hold behind", async () => {
  const written = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  await using f = await contentFixture({
    write: async (path, data): Promise<void> => {
      await nodeContentFiles.write(path, data);
      written.resolve(undefined);
      await gate.promise;
    },
  });
  const lease = leaseContentStore(f.store, "client-a", "check", "lease-1");
  const ingesting = lease.ingest([alpha, bravo]);
  await written.promise;
  await lease.close();
  gate.resolve(undefined);
  await ingesting;
  expect(f.table("content_refs")).toEqual([]);
  expect((await f.store.collect()).removed).toBeGreaterThan(0);
});

// Kills: automatic collection deciding while a lease's sync apply is in its busy window, or a
// closed window that never reopens collection.
test("idle collection waits out every open busy window", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const first = leaseContentStore(f.store, "client-a", "check", "lease-1");
  const second = leaseContentStore(f.store, "client-b", "check", "lease-2");
  const closeFirst = first.busy();
  const closeSecond = second.busy();
  expect(await f.store.collectWhenIdle()).toBeUndefined();
  closeFirst();
  closeFirst();
  expect(await f.store.collectWhenIdle()).toBeUndefined();
  expect(f.blobFiles()).toHaveLength(1);
  closeSecond();
  expect(await f.store.collectWhenIdle()).toEqual({ removed: 1, bytes: alpha.size });
  expect(f.blobFiles()).toEqual([]);
});

// Kills: stopping an ingest at the first blob the cap refuses, so one large file keeps every later
// file of the same apply out of the store.
test("a blob the cap refuses does not keep the later blobs of an ingest out", async () => {
  await using f = await contentFixture({}, { maxBytes: 10 });
  const large = blob("a blob larger than the cap");
  const lease = leaseContentStore(f.store, "client-a", "check", "lease-1");
  const hold = await lease.ingest([large, alpha, bravo]);
  expect(f.store.findMissing("client-a", "check", [large, alpha, bravo])).toEqual([
    { sha256: large.sha256, size: large.size },
  ]);
  expect(f.table("content_refs")).toHaveLength(2);
  await hold.release();
  expect(f.table("content_refs")).toEqual([]);
});

// Kills: an idle collection that keeps unlinking after a sync apply opens its busy window, since
// the unlinks run after the synchronous decision.
test("an idle collection stops unlinking once a busy window opens", async () => {
  const watched: { store?: ClientContentStore; closeWindow?: (() => void) | undefined } = {};
  await using f = await contentFixture({
    remove: async (path): Promise<void> => {
      await nodeContentFiles.remove(path);
      watched.closeWindow ??= watched.store?.busyWindow();
    },
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  await f.store.upload("client-a", "check", bravo, bravo.data);
  watched.store = f.store;
  expect(await f.store.collectWhenIdle()).toEqual({ removed: 2, bytes: alpha.size + bravo.size });
  expect(f.blobFiles()).toHaveLength(1);
  expect(f.table("content_unlinks")).toHaveLength(1);
  watched.closeWindow?.();
  await f.store.collectWhenIdle();
  expect(f.blobFiles()).toEqual([]);
});

// Kills: skipping the blobs the cap refuses without a trace, so an operator cannot tell that a
// cap too small for the uploads is keeping files out of the store; or logging a line per blob or
// one that names a digest.
test("an ingest the cap refused blobs of logs one line with the counts", async () => {
  await using f = await contentFixture({}, { maxBytes: 10 });
  const lease = leaseContentStore(f.store, "client-a", "check", "lease-1");
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await lease.ingest([alpha]);
    expect(log.mock.calls).toEqual([]);
    await lease.ingest([blob("a blob larger than the cap"), bravo, blob("another one too large")]);
    expect(log.mock.calls).toEqual([["Content store cap refused 2 of 3 uploaded blobs"]]);
  } finally {
    log.mockRestore();
  }
});
