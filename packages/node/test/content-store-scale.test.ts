import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";

import { blob, contentFixture, seedIndex } from "./content-fixture.js";

// The deadlines are many times what bounded index work takes on a slow runner and a fraction of
// what a scan of the seeded index for every blob takes on a fast one.

// Kills: unindexing each collected blob by a column no index covers, so every delete of a bounded
// pass scans the client's whole namespace and one pass stalls the node for seconds.
test(
  "a bounded collection pass does not scan a large index for every blob it unindexes",
  async () => {
    await using f = await contentFixture();
    await seedIndex(f, 200_000, 1000);
    const started = performance.now();
    expect(await f.store.collectWhenIdle({ limit: 256 })).toEqual({ removed: 256, bytes: 256_000 });
    expect(performance.now() - started).toBeLessThan(1000);
  },
  { timeout: 120_000 },
);

// Kills: choosing what an over-cap upload evicts with a query that reads the whole index, so every
// file uploaded into a root at its cap, which is the steady state, stalls the node for a scan.
test(
  "uploads into a full root do not read the whole index for each file",
  async () => {
    // No fsync: the deadline is about index work, not about the disk.
    await using f = await contentFixture(
      {
        write: (path, data): Promise<void> => writeFile(path, data, { flag: "wx" }),
        syncDirectory: (): Promise<void> => Promise.resolve(),
      },
      { maxBytes: 200_000_000 },
    );
    await seedIndex(f, 200_000, 1000);
    const files = Array.from({ length: 50 }, (_, n) => blob(String(n).padStart(1000, "f")));
    const started = performance.now();
    const outcomes: string[] = [];
    for (const entry of files) {
      outcomes.push(await f.store.upload("client-a", "check", entry, entry.data));
    }
    expect(performance.now() - started).toBeLessThan(1500);
    expect(new Set(outcomes)).toEqual(new Set(["stored"]));
    expect(f.store.findMissing("client-a", "check", files)).toEqual([]);
  },
  { timeout: 120_000 },
);
