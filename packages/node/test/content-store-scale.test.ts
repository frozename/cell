import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";

import { blob, contentFixture, seedIndex } from "./content-fixture.js";
import { planSteps, sqlWork, unboundedSteps } from "./content-sql-work.js";

// The index is many times larger than any bound below, and the work is counted, not timed: the
// statements a bounded operation runs, how SQLite reaches their rows, and how many rows come back.
const INDEXED = 20_000;

// Kills: unindexing each collected blob by a column no index covers, so every delete of a bounded
// pass reads the client's whole namespace and one pass stalls the node for seconds; or reading the
// index for the pass in one statement instead of in steps that stop at its limit.
test("a bounded collection pass reaches blobs by row key and reads no more rows than its limit needs", async () => {
  await using f = await contentFixture();
  await seedIndex(f, INDEXED, 1000);
  const { result, work } = await sqlWork(() => f.store.collectWhenIdle({ limit: 256 }));
  expect(result).toEqual({ removed: 256, bytes: 256_000 });
  const steps = planSteps(f.root, work.statements);
  expect(steps.filter((step) => step.includes("PRIMARY KEY (rowid=?)"))).toHaveLength(1);
  expect(unboundedSteps(steps)).toEqual([]);
  // The limit, plus at most one more step of the walk.
  expect(work.rows).toBeLessThanOrEqual(256 + 64);
});

// Kills: choosing what an over-cap upload evicts with a query that reads the whole index, so every
// file uploaded into a root at its cap, which is the steady state, stalls the node for a scan.
test("uploads into a full root read a bounded run of the index for each file", async () => {
  // No fsync: the test is about index work, not about the disk.
  await using f = await contentFixture(
    {
      write: (path, data): Promise<void> => writeFile(path, data, { flag: "wx" }),
      syncDirectory: (): Promise<void> => Promise.resolve(),
    },
    { maxBytes: INDEXED * 4096 },
  );
  // Full by the bytes of its blobs and by their number.
  await seedIndex(f, INDEXED, 4096);
  const files = Array.from({ length: 50 }, (_, n) => blob(String(n).padStart(4096, "f")));
  const { result: outcomes, work } = await sqlWork(async () => {
    const stored: string[] = [];
    for (const entry of files) {
      stored.push(await f.store.upload("client-a", "check", entry, entry.data));
    }
    return stored;
  });
  expect(new Set(outcomes)).toEqual(new Set(["stored"]));
  expect(f.store.findMissing("client-a", "check", files)).toEqual([]);
  expect(unboundedSteps(planSteps(f.root, work.statements))).toEqual([]);
  // For each file: one step of the walk, the files recorded earlier it may retry, and its own row.
  expect(work.rows).toBeLessThanOrEqual(files.length * (64 + 16 + 2));
});
