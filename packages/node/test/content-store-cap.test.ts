import { expect, test } from "bun:test";

import { blob, contentFixture, refusal } from "./content-fixture.js";

const alpha = blob("alpha");
const bravo = blob("bravo");
const chars = blob("chars");
const delta = blob("delta");

function holder(name: string): { holder: string; scope: string } {
  return { holder: name, scope: "lease" };
}

// Kills: ignoring the cap, or evicting a held blob instead of collecting only unreferenced ones.
test("an ingest over the cap collects unreferenced blobs first and keeps held ones", async () => {
  await using f = await contentFixture({}, { maxBytes: 10 });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  await f.store.upload("client-a", "check", bravo, bravo.data, holder("bravo"));
  expect(await f.store.upload("client-a", "check", chars, chars.data, holder("chars"))).toBe(
    "stored",
  );
  expect(f.store.findMissing("client-a", "check", [alpha, bravo, chars])).toEqual([
    { sha256: alpha.sha256, size: alpha.size },
  ]);
  expect(f.blobFiles()).toHaveLength(2);
});

// Kills: storing past the cap when collection cannot make room, or evicting a held blob to fit.
test("an ingest still over the cap after collection is refused and held blobs stay", async () => {
  await using f = await contentFixture({}, { maxBytes: 10 });
  await f.store.upload("client-a", "check", bravo, bravo.data, holder("bravo"));
  await f.store.upload("client-b", "check", chars, chars.data, holder("chars"));
  expect(
    await refusal(f.store.upload("client-a", "check", delta, delta.data, holder("delta"))),
  ).toMatchObject({ name: "ContentStoreRefusal", code: "store-full" });
  expect(f.store.findMissing("client-a", "check", [bravo, delta])).toEqual([
    { sha256: delta.sha256, size: delta.size },
  ]);
  expect(f.store.findMissing("client-b", "check", [chars])).toEqual([]);
  expect(f.blobFiles()).toHaveLength(2);
  expect(f.table("content_unlinks")).toEqual([]);
});

// Kills: checking the cap only before the write, so two concurrent ingests that each fit alone are
// both indexed and the store ends over its cap.
test("concurrent ingests never index past the cap together", async () => {
  await using f = await contentFixture({}, { maxBytes: 5 });
  const outcomes = await Promise.allSettled([
    f.store.upload("client-a", "check", alpha, alpha.data, holder("alpha")),
    f.store.upload("client-a", "check", bravo, bravo.data, holder("bravo")),
  ]);
  expect(outcomes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(outcomes.find(({ status }) => status === "rejected")).toMatchObject({
    reason: { code: "store-full" },
  });
  expect(f.table("content_blobs")).toHaveLength(1);
  expect(f.blobFiles()).toHaveLength(1);
});

// Kills: applying a cap to a store opened without one.
test("a store without a cap stays unbounded", async () => {
  await using f = await contentFixture();
  for (const entry of [alpha, bravo, chars, delta]) {
    expect(await f.store.upload("client-a", "check", entry, entry.data, holder(entry.sha256))).toBe(
      "stored",
    );
  }
  expect(f.blobFiles()).toHaveLength(4);
});

// Kills: making room with an unbounded collection, which unlinks every unreferenced blob in the
// root (possibly during another lease's busy window) when one blob's worth would do.
test("an ingest over the cap collects only as many unreferenced bytes as it needs", async () => {
  await using f = await contentFixture({}, { maxBytes: 15 });
  for (const entry of [alpha, bravo, chars]) {
    await f.store.upload("client-a", "check", entry, entry.data);
  }
  expect(await f.store.upload("client-a", "check", delta, delta.data, holder("delta"))).toBe(
    "stored",
  );
  expect(f.store.findMissing("client-a", "check", [alpha, bravo, chars])).toHaveLength(1);
  expect(f.table("content_blobs")).toHaveLength(3);
  expect(f.blobFiles()).toHaveLength(3);
});
