import { expect, test } from "bun:test";

import { nodeContentFiles } from "../src/content-files.js";
import { blob, contentFixture, refusal, seedIndex } from "./content-fixture.js";

const alpha = blob("alpha");
const bravo = blob("bravo");
const chars = blob("chars");
const delta = blob("delta");

function holder(name: string): { holder: string; scope: string } {
  return { holder: name, scope: "lease" };
}

// Kills: examining the whole index for an over-cap upload, so a root kept full by held blobs pays
// a scan of every blob on each upload; or starting each examination at the oldest blob, so a run
// of held blobs longer than one examination keeps every later upload out.
test("an over-cap upload examines a bounded run of the index and the next continues after it", async () => {
  await using f = await contentFixture({}, { maxBytes: 1105 });
  const run = await seedIndex(f, 1100, 1);
  expect(f.store.pin("client-a", "check", run, holder("run")).size).toBe(1100);
  await f.store.upload("client-a", "check", alpha, alpha.data);
  expect(await refusal(f.store.upload("client-a", "check", bravo, bravo.data))).toMatchObject({
    code: "store-full",
  });
  expect(f.store.findMissing("client-a", "check", [alpha])).toEqual([]);
  expect(await f.store.upload("client-a", "check", bravo, bravo.data)).toBe("stored");
  expect(f.store.findMissing("client-a", "check", [alpha, bravo])).toEqual([
    { sha256: alpha.sha256, size: alpha.size },
  ]);
});

// Kills: an idle collection that reads past every held blob to find its limit of unreferenced
// ones, or one that starts each bounded examination at the oldest blob again.
test("an idle collection with a scan examines that many blobs and the next continues after them", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data, holder("alpha"));
  await f.store.upload("client-a", "check", bravo, bravo.data, holder("bravo"));
  await f.store.upload("client-a", "check", chars, chars.data);
  await f.store.upload("client-a", "check", delta, delta.data);
  expect(await f.store.collectWhenIdle({ limit: 4, scan: 2 })).toEqual({ removed: 0, bytes: 0 });
  expect(await f.store.collectWhenIdle({ limit: 4, scan: 2 })).toEqual({
    removed: 2,
    bytes: chars.size + delta.size,
  });
  expect(f.store.findMissing("client-a", "check", [alpha, bravo])).toEqual([]);
});

// Kills: one fixed examination budget whatever the upload's size, so a large file that needs many
// small blobs evicted, or lies behind a few more held ones, is never stored in a full root.
test("a larger over-cap upload may examine more of the index", async () => {
  const stored = blob("s".repeat(7 * 1024));
  const larger = blob("l".repeat(7 * 1024));
  await using f = await contentFixture({}, { maxBytes: 1030 + stored.size });
  const run = await seedIndex(f, 1030, 1);
  expect(f.store.pin("client-a", "check", run, holder("run")).size).toBe(1030);
  await f.store.upload("client-a", "check", stored, stored.data);
  expect(await f.store.upload("client-a", "check", larger, larger.data)).toBe("stored");
  expect(f.store.findMissing("client-a", "check", [stored])).toHaveLength(1);
});

// Kills: examining the index for an over-cap upload in the caller's own turn of the event loop. A
// refused upload awaits no I/O, so an ingest whose every file is refused would hold the loop for
// all of them.
test("an upload that examines the index for room lets the event loop turn first", async () => {
  await using f = await contentFixture({}, { maxBytes: 5 });
  await f.store.upload("client-a", "check", alpha, alpha.data, holder("alpha"));
  let turned = false;
  setImmediate(() => {
    turned = true;
  });
  expect(await refusal(f.store.upload("client-a", "check", bravo, bravo.data))).toMatchObject({
    code: "store-full",
  });
  expect(turned).toBe(true);
});

// Kills: unlinking every earlier recorded file before an over-cap upload is written, so each such
// upload retries every file whose removal keeps failing on the path the apply waits for; or
// retrying the same first files each time, so the ones behind them are never tried.
test("an over-cap upload tries a bounded run of earlier recorded files and the next the run after", async () => {
  const stuck = Array.from({ length: 20 }, (_, n) => blob(`s${String(n).padStart(3, "0")}`));
  const tried: string[] = [];
  await using f = await contentFixture(
    {
      remove: async (path): Promise<void> => {
        const digest = stuck.find(({ sha256 }) => path.includes(sha256))?.sha256;
        if (digest !== undefined) {
          tried.push(digest);
          throw new Error("EIO");
        }
        await nodeContentFiles.remove(path);
      },
    },
    { maxBytes: 80 },
  );
  for (const entry of stuck) await f.store.upload("client-a", "check", entry, entry.data);
  expect((await f.store.collect()).removed).toBe(20);
  expect(f.table("content_unlinks")).toHaveLength(20);
  for (let n = 0; n < 20; n += 1) {
    const entry = blob(`f${String(n).padStart(3, "0")}`);
    await f.store.upload("client-a", "check", entry, entry.data);
  }
  tried.length = 0;
  await f.store.upload("client-a", "check", alpha, alpha.data);
  expect(tried).toHaveLength(16);
  await f.store.upload("client-a", "check", bravo, bravo.data);
  expect(new Set(tried).size).toBe(20);
  expect(tried).toHaveLength(20);
});

// Kills: a bounded examination that stops at the end of the index instead of starting over, so the
// blobs before the remembered position are never examined again.
test("a bounded examination starts over at the end of the index", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data, holder("alpha"));
  await f.store.upload("client-a", "check", bravo, bravo.data);
  expect(await f.store.collectWhenIdle({ limit: 2, scan: 2 })).toEqual({
    removed: 1,
    bytes: bravo.size,
  });
  f.store.release("client-a", "check", "alpha");
  expect(await f.store.collectWhenIdle({ limit: 2, scan: 2 })).toEqual({
    removed: 1,
    bytes: alpha.size,
  });
});

// Kills: examining the index for an upload larger than the cap, which can never fit, so each such
// upload pays an examination and moves the position the next one starts from.
test("an upload larger than the cap examines nothing", async () => {
  await using f = await contentFixture({}, { maxBytes: 1100 });
  const [oldest] = await seedIndex(f, 1100, 1);
  if (oldest === undefined) throw new Error("seeded blobs");
  const large = blob("x".repeat(1101));
  expect(await refusal(f.store.upload("client-a", "check", large, large.data))).toMatchObject({
    code: "store-full",
  });
  expect(await f.store.collectWhenIdle({ limit: 1, scan: 1 })).toEqual({ removed: 1, bytes: 1 });
  expect(f.store.findMissing("client-a", "check", [oldest])).toEqual([oldest]);
});

// Kills: refusing an upload larger than the cap in the caller's own turn of the event loop. Such a
// refusal awaits no I/O either, so an ingest made only of files larger than the cap would run in
// one turn.
test("an upload larger than the cap lets the event loop turn before it is refused", async () => {
  await using f = await contentFixture({}, { maxBytes: 5 });
  const large = blob("larger");
  let turned = false;
  setImmediate(() => {
    turned = true;
  });
  expect(await refusal(f.store.upload("client-a", "check", large, large.data))).toMatchObject({
    code: "store-full",
  });
  expect(turned).toBe(true);
});
