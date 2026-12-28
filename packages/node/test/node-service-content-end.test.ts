import type { GitImportOutcome } from "@cell/executor";

import { expect, test } from "bun:test";

import { nodeContentFiles } from "../src/content-files.js";
import { leaseContentStore } from "../src/content-lease.js";
import { createNodeService } from "../src/index.js";
import { blob, contentFixture } from "./content-fixture.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease } from "./node-service-fixture.js";

const FILES = 20;
/** The file being written when the lease ends. */
const IN_HAND = 3;
const head = "c".repeat(40);
const body = new Uint8Array(64);

// Kills: storing every remaining file of an ended lease's import before its unit is removed, storing
// a file no holder was named for, or leaving the lease's holds behind.
test.each(["release", "expiry", "shutdown"])(
  "a lease ended by %s stores at most the file in hand before its cleanup",
  async (end) => {
    const writing = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    let writes = 0;
    let unreferenced = 0;
    await using content = await contentFixture({
      write: async (path, bytes): Promise<void> => {
        const refs = content.table("content_refs").length;
        if (content.table("content_blobs").length !== refs) unreferenced += 1;
        writes += 1;
        await nodeContentFiles.write(path, bytes);
        if (writes !== IN_HAND) return;
        writing.resolve(undefined);
        await gate.promise;
      },
    });
    using database = temporaryDatabase();
    const f = configure(database.path);
    f.controls.classKind = "terminal";
    f.controls.verbs = ["hello", "version", "probe", "exec", "run", "git-in"];
    f.controls.gitImport = (requested): Promise<GitImportOutcome> =>
      Promise.resolve({
        ok: true,
        head: requested,
        entries: Array.from({ length: FILES }, (_, at) => {
          const name = `file-${String(at).padStart(2, "0")}`;
          return { path: name, type: "file", mode: 0o644, data: blob(name).data };
        }),
      });
    const service = await createNodeService({
      ...f.deps,
      gitIn: "on",
      contentStore: content.store,
    });
    const ends: Record<string, () => Promise<unknown>> = {
      release: async () =>
        data(await service.control.release(f.base.auth({ leaseId: grant.leaseId }))),
      expiry: async () => {
        f.base.state.now += 10_000;
        await service.control.sweep();
      },
      shutdown: () => service.close(),
    };
    const grant = await lease(service, f, {
      ...acquireInput,
      kind: "terminal",
      preemptible: false,
    });
    try {
      const importing = exchange(service, grant, "git-in", { head, bytes: body.length }, body);
      await writing.promise;
      const ending = ends[end]?.();
      // The end reaches the lease while the file is still being written.
      await Bun.sleep(20);
      expect(f.controls.cleanups).toEqual([]);
      gate.resolve(undefined);
      await ending;
      expect(f.controls.cleanups).toEqual([grant.leaseId]);
      expect(writes).toBe(IN_HAND);
      expect(unreferenced).toBe(0);
      expect((await importing).sshExit).not.toBe(0);
      expect(content.table("content_refs")).toEqual([]);
      expect(content.table("content_blobs")).toHaveLength(IN_HAND);
      expect(content.blobFiles()).toHaveLength(IN_HAND);
      expect((await content.store.collect()).removed).toBe(IN_HAND);
    } finally {
      gate.resolve(undefined);
      await service.close();
    }
  },
);

// Kills: storing the first file of a recording that starts only after its lease was told to stop.
test("a stopped lease records nothing more, and closing it releases what it holds", async () => {
  await using content = await contentFixture();
  const alpha = blob("alpha");
  const bravo = blob("bravo");
  const view = leaseContentStore(content.store, "client-a", "check", "lease-1");
  await view.ingest([alpha]);
  await view.retain([alpha]);
  view.stop();
  await view.ingest([bravo]);
  expect(content.store.findMissing("client-a", "check", [alpha, bravo])).toEqual([
    { sha256: bravo.sha256, size: bravo.size },
  ]);
  expect(content.table("content_refs")).not.toEqual([]);
  await view.close();
  expect(content.table("content_refs")).toEqual([]);
});
