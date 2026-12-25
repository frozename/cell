import { expect, test } from "bun:test";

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
