import { expect, test } from "bun:test";

import { nodeContentFiles } from "../src/content-files.js";
import { leaseContentStore } from "../src/content-lease.js";
import { blob, contentFixture } from "./content-fixture.js";

const alpha = blob("alpha");
const bravo = blob("bravo");

// Kills: an upload still in flight when the lease closes holding its blob after the close, so a
// record that finishes outside the busy window pins a dead lease's bytes until the next restart.
test("an ingest that outlives its lease leaves no hold behind", async () => {
  const written = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  await using f = await contentFixture({
    write: async (path, data): Promise<void> => {
      await nodeContentFiles.write(path, data);
      written.resolve(undefined);
      await gate.promise;
    },
  });
  const lease = leaseContentStore(f.store, "client-a", "check", "lease-1");
  const ingesting = lease.ingest([alpha, bravo]);
  await written.promise;
  lease.close();
  gate.resolve(undefined);
  await ingesting;
  expect(f.table("content_refs")).toEqual([]);
  expect((await f.store.collect()).removed).toBeGreaterThan(0);
});
