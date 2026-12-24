import { expect, test } from "bun:test";

import { scheduleContentCollection } from "../src/content-collection.js";
import { contentFixture } from "./content-fixture.js";

// Kills: arming a timer the runtime cannot wait out, which it clamps to 1 ms, when an embedder
// calls the schedule directly with an out-of-range interval.
test.each([0, -1, 1.5, 2_147_484, 3_000_000])("the interval %p is refused", async (intervalS) => {
  await using f = await contentFixture();
  const closing = new AbortController();
  try {
    expect(() => scheduleContentCollection(f.store, intervalS, closing.signal)).toThrow(RangeError);
  } finally {
    closing.abort();
  }
});
