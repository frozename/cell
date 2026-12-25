import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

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

// Kills: collecting before knowing whether collection can make room, so an upload larger than the
// cap empties every other client's unreferenced blobs and is refused anyway.
test("an ingest larger than the cap is refused without collecting anything", async () => {
  await using f = await contentFixture({}, { maxBytes: 20 });
  for (const entry of [alpha, bravo, chars]) {
    await f.store.upload("client-b", "check", entry, entry.data);
  }
  const large = blob("a blob larger than the whole cap");
  expect(await refusal(f.store.upload("client-a", "check", large, large.data))).toMatchObject({
    code: "store-full",
  });
  expect(f.store.findMissing("client-b", "check", [alpha, bravo, chars])).toEqual([]);
  expect(f.blobFiles()).toHaveLength(3);
});

// Kills: collecting when even every unreferenced blob together would not make room, so a refused
// ingest still drops the cache the cap had room for.
test("an ingest that collection cannot make room for keeps the unreferenced blobs", async () => {
  await using f = await contentFixture({}, { maxBytes: 15 });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  await f.store.upload("client-a", "check", bravo, bravo.data, holder("bravo"));
  await f.store.upload("client-a", "check", chars, chars.data, holder("chars"));
  const pair = blob("delta-echo");
  expect(
    await refusal(f.store.upload("client-a", "check", pair, pair.data, holder("pair"))),
  ).toMatchObject({ code: "store-full" });
  expect(f.store.findMissing("client-a", "check", [alpha, bravo, chars, pair])).toEqual([
    { sha256: pair.sha256, size: pair.size },
  ]);
  expect(f.blobFiles()).toHaveLength(3);
  expect(f.table("content_unlinks")).toEqual([]);
});

// Kills: unlinking the files an over-cap ingest collects while a sync apply is in its busy window,
// or never unlinking them once the window closes.
test("an over-cap ingest during a busy window leaves the unlinks until the window closes", async () => {
  await using f = await contentFixture({}, { maxBytes: 10 });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  await f.store.upload("client-a", "check", bravo, bravo.data, holder("bravo"));
  const closeWindow = f.store.busyWindow();
  expect(await f.store.upload("client-a", "check", chars, chars.data, holder("chars"))).toBe(
    "stored",
  );
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
  expect(f.blobFiles()).toHaveLength(3);
  expect(f.table("content_unlinks")).toHaveLength(1);
  closeWindow();
  expect(await f.store.collectWhenIdle()).toEqual({ removed: 0, bytes: 0 });
  expect(f.blobFiles()).toHaveLength(2);
  expect(f.table("content_unlinks")).toEqual([]);
});

// Kills: a total of the indexed bytes that a dropped corrupt blob does not lower, or that a reopen
// does not rebuild from the index, so the cap refuses room it has or grants room it lacks.
test("the cap counts the bytes the index holds across a drop and a reopen", async () => {
  await using f = await contentFixture({}, { maxBytes: 10 });
  await f.store.upload("client-a", "check", alpha, alpha.data, holder("alpha"));
  await f.store.upload("client-a", "check", bravo, bravo.data, holder("bravo"));
  const [stored] = f.blobFiles().filter((file) => file.includes(alpha.sha256));
  writeFileSync(join(f.root, "blobs", stored ?? "missing"), "alphb");
  expect(await refusal(f.store.read("client-a", "check", alpha.sha256))).toMatchObject({
    code: "corrupt",
  });
  expect(await f.store.upload("client-a", "check", chars, chars.data, holder("chars"))).toBe(
    "stored",
  );
  const store = await f.reopen();
  expect(store.pin("client-a", "check", [bravo, chars], holder("both")).size).toBe(2);
  expect(
    await refusal(store.upload("client-a", "check", delta, delta.data, holder("delta"))),
  ).toMatchObject({ code: "store-full" });
});
