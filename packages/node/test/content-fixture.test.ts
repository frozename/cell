import { expect, test } from "bun:test";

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
