import { expect, test } from "bun:test";

import { contentFixture, seedIndex } from "./content-fixture.js";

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
