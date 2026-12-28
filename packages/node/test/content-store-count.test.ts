import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { contentBlobLimit } from "../src/content-config.js";
import { blob, contentFixture, refusal, seedIndex } from "./content-fixture.js";

const alpha = blob("alpha");
const bravo = blob("bravo");
// A cap far above what the seeded one-byte blobs add up to, so only their number can bind.
const maxBytes = 1024 * 1024;
const limit = contentBlobLimit(maxBytes) ?? 0;
const run = { holder: "run", scope: "lease" };

// Kills: a cap that no number of blobs reaches, a limit below what a cap of ordinary files holds,
// or a limit for a store that was given no cap.
test("a cap allows one blob for each 4 KiB of it and at least 4096", () => {
  const gib = 1024 ** 3;
  expect(contentBlobLimit(gib)).toBe(262_144);
  expect(contentBlobLimit(4096 * 5000 + 4095)).toBe(5000);
  expect(contentBlobLimit(1)).toBe(4096);
  expect(contentBlobLimit(undefined)).toBeUndefined();
});

// Kills: counting only the bytes of the blobs against the cap, so any number of tiny ones is
// stored; or evicting more than the upload needs.
test("an upload past the number of blobs collects an unreferenced one", async () => {
  await using f = await contentFixture({}, { maxBytes });
  const seeded = await seedIndex(f, limit, 1);
  expect(await f.store.upload("client-a", "check", alpha, alpha.data)).toBe("stored");
  expect(f.table("content_blobs")).toHaveLength(limit);
  expect(f.store.findMissing("client-a", "check", seeded)).toHaveLength(1);
});

// Kills: storing past the number of blobs when all are held, evicting a held one, deciding it only
// before the write, or not counting a dropped blob out.
test("held blobs keep a root at its number of blobs until one is gone", async () => {
  await using f = await contentFixture({}, { maxBytes });
  const seeded = await seedIndex(f, limit - 1, 1);
  f.store.pin("client-a", "check", seeded, run);
  const outcomes = await Promise.allSettled(
    [alpha, bravo].map((entry) => f.store.upload("client-a", "check", entry, entry.data, run)),
  );
  expect(outcomes.map(({ status }) => status).toSorted()).toEqual(["fulfilled", "rejected"]);
  expect(f.table("content_blobs")).toHaveLength(limit);
  const [kept, refused] = outcomes[0]?.status === "fulfilled" ? [alpha, bravo] : [bravo, alpha];
  expect(await refusal(f.store.upload("client-a", "check", refused, refused.data))).toMatchObject({
    code: "store-full",
  });
  expect(f.store.findMissing("client-a", "check", seeded)).toEqual([]);
  rmSync(join(f.root, "blobs"), { recursive: true });
  expect(await refusal(f.store.read("client-a", "check", kept.sha256))).toMatchObject({
    code: "corrupt",
  });
  expect(await f.store.upload("client-a", "check", refused, refused.data)).toBe("stored");
});

// Kills: refusing every upload for good into a root that already holds more blobs than its cap
// allows, or collecting all of the excess in one step.
test("uploads into a root with too many blobs bring it back to the limit in bounded steps", async () => {
  await using f = await contentFixture({}, { maxBytes });
  await seedIndex(f, limit + 2500, 1);
  expect(await refusal(f.store.upload("client-a", "check", alpha, alpha.data))).toMatchObject({
    code: "store-full",
  });
  expect(f.table("content_blobs")).toHaveLength(limit + 2500 - 1024);
  expect(await f.store.upload("client-a", "check", alpha, alpha.data)).toBe("stored");
  expect(f.table("content_blobs")).toHaveLength(limit);
});
