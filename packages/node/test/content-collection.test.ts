import { expect, spyOn, test } from "bun:test";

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

// Kills: logging a failed pass's error object, whose message can carry store-root paths, instead
// of a fixed line.
test("a failed collection pass logs a fixed line and nothing of the error", async () => {
  await using f = await contentFixture();
  f.store.close();
  const logged = Promise.withResolvers<undefined>();
  const log = spyOn(console, "error").mockImplementation(() => {
    logged.resolve(undefined);
  });
  const closing = new AbortController();
  try {
    scheduleContentCollection(f.store, 1, closing.signal);
    await logged.promise;
    expect(log.mock.calls).toEqual([["Content collection pass failed"]]);
  } finally {
    closing.abort();
    log.mockRestore();
  }
});
