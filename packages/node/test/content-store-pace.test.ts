import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { leaseContentStore } from "../src/content-lease.js";
import { blob, contentFixture } from "./content-fixture.js";

const MIB = 1024 * 1024;

/** The most `count` grew between two turns of the event loop while `work` ran. */
async function largestStep(count: () => number, work: () => Promise<unknown>): Promise<number> {
  let seen = count();
  let most = 0;
  let running = true;
  const turn = (): void => {
    most = Math.max(most, count() - seen);
    seen = count();
    if (running) setImmediate(turn);
  };
  setImmediate(turn);
  await work();
  running = false;
  return Math.max(most, count() - seen);
}

/** What every hash in the process has been given, in bytes, while `work` ran. */
async function hashing(work: (hashed: () => number) => Promise<void>): Promise<void> {
  const prototype = Object.getPrototypeOf(createHash("sha256")) as {
    update: (this: object, data: string | Uint8Array) => unknown;
  };
  const update = prototype.update;
  let hashed = 0;
  const counted = spyOn(prototype, "update").mockImplementation(function (this: object, data) {
    hashed += data.length;
    return update.call(this, data);
  });
  try {
    await work(() => hashed);
  } finally {
    counted.mockRestore();
  }
}

// Kills: hashing a whole blob in one step when it is stored, read back or materialized, so one
// large file holds the event loop for as long as its hash takes.
test("a large blob is hashed in pieces between which the event loop turns", async () => {
  await using f = await contentFixture();
  const large = blob("x".repeat(8 * MIB + 3));
  await hashing(async (hashed) => {
    for (const work of [
      (): Promise<unknown> => f.store.upload("client-a", "check", large, large.data),
      (): Promise<unknown> => f.store.read("client-a", "check", large.sha256),
      (): Promise<unknown> =>
        f.store.materialize("client-a", "check", large.sha256, join(f.root, "target")),
    ]) {
      const before = hashed();
      expect(await largestStep(hashed, work)).toBeLessThanOrEqual(2 * MIB);
      expect(hashed() - before).toBeGreaterThanOrEqual(large.size);
    }
  });
});

// Kills: an ingest whose blobs are all stored already, which waits for no file, checking every one
// of them in a single turn of the event loop.
test("an ingest of blobs the store has yields between them", async () => {
  await using f = await contentFixture();
  const lease = leaseContentStore(f.store, "client-a", "check", "lease");
  const small = blob("small");
  await (await lease.ingest([small])).release();
  const uploads = spyOn(f.store, "upload");
  try {
    const step = await largestStep(
      () => uploads.mock.calls.length,
      () => lease.ingest(Array.from({ length: 2000 }, () => small)),
    );
    expect(uploads).toHaveBeenCalledTimes(2000);
    expect(step).toBeLessThanOrEqual(512);
  } finally {
    uploads.mockRestore();
  }
});

// Kills: counting a blob of any size as a small one, so that an ingest of many blobs, each too small
// for its hash to yield, hashes hundreds of MiB in a single turn of the event loop.
test("an ingest of blobs just under a MiB yields by the bytes it hashes", async () => {
  await using f = await contentFixture();
  const lease = leaseContentStore(f.store, "client-a", "check", "lease");
  const near = blob("n".repeat(MIB - 1));
  await (await lease.ingest([near])).release();
  await hashing(async (hashed) => {
    const before = hashed();
    const step = await largestStep(hashed, () =>
      lease.ingest(Array.from({ length: 32 }, () => near)),
    );
    expect(hashed() - before).toBeGreaterThanOrEqual(32 * near.size);
    // Two blobs and the few bytes hashed to name the client's namespace.
    expect(step).toBeLessThanOrEqual(2 * MIB + 4096);
  });
});
