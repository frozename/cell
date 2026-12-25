import { expect, spyOn, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import { nodeContentFiles } from "../src/content-files.js";
import { blob, contentFixture, seedIndex } from "./content-fixture.js";

const alpha = blob("alpha");

// Kills: seeding the index reopening the store with the real file steps, so a test that replaces
// a step (to count it, fail it or skip its fsync) runs against the real one once it has seeded.
test("seeding the index keeps the file steps the store was opened with", async () => {
  const opened: string[] = [];
  const reopened: string[] = [];
  await using f = await contentFixture({
    write: async (path, data): Promise<void> => {
      opened.push(path);
      await nodeContentFiles.write(path, data);
    },
  });
  await seedIndex(f, 1, 1);
  await f.store.upload("client-a", "check", alpha, alpha.data);
  expect(opened).toHaveLength(1);
  await f.reopen({
    write: async (path, data): Promise<void> => {
      reopened.push(path);
      await nodeContentFiles.write(path, data);
    },
  });
  await seedIndex(f, 1, 1);
  const bravo = blob("bravo");
  await f.store.upload("client-a", "check", bravo, bravo.data);
  expect([opened.length, reopened.length]).toEqual([1, 1]);
});

// Kills: the fixture closing its store under a running deferred unlink pass, whose fixed failure
// line then lands in whichever test runs next.
test("disposing the fixture lets a running deferred unlink pass end first", async () => {
  const removed: string[] = [];
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    {
      await using f = await contentFixture(
        {
          remove: async (path): Promise<void> => {
            await nodeContentFiles.remove(path);
            removed.push(path);
          },
        },
        { maxBytes: 5 },
      );
      const closeWindow = f.store.busyWindow();
      await f.store.upload("client-a", "check", alpha, alpha.data);
      const bravo = blob("bravo");
      await f.store.upload("client-a", "check", bravo, bravo.data);
      expect(f.table("content_unlinks")).toHaveLength(1);
      closeWindow();
    }
    expect(removed).toHaveLength(1);
    // A pass still due its last turn queued it before this one.
    await setImmediate();
    expect(log.mock.calls).toEqual([]);
  } finally {
    log.mockRestore();
  }
});
