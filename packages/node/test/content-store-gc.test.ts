import { expect, test } from "bun:test";
import { copyFile, writeFile } from "node:fs/promises";

import type { ClientContentStore } from "../src/content-store.js";

import { nodeContentFiles } from "../src/content-files.js";
import { leaseContentStore } from "../src/content-lease.js";
import { blob, contentFixture, refusal } from "./content-fixture.js";

const alpha = blob("alpha");
const bravo = blob("bravo");

function latch(): { wait: Promise<undefined>; open(): void } {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    wait: promise,
    open: (): void => {
      resolve(undefined);
    },
  };
}

// Kills: collecting a blob while any holder still references it, or a release dropping all holders.
test("a blob survives collection until its last holder releases it", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  f.store.pin("client-a", "check", [alpha], { holder: "one", scope: "lease-1" });
  f.store.pin("client-a", "check", [alpha], { holder: "two", scope: "lease-2" });
  expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
  f.store.release("client-a", "check", "one");
  f.store.release("client-a", "check", "one");
  expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
  await f.store.releaseScope("client-a", "check", "lease-2");
  expect(await f.store.collect()).toEqual({ removed: 1, bytes: alpha.size });
  expect(f.blobFiles()).toEqual([]);
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
});

// Kills: one client's release or holder removing another client's hold on the same digest.
test("holders are per client: another client's release cannot free a blob", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  f.store.pin("client-a", "check", [alpha], { holder: "shared-name", scope: "lease" });
  f.store.release("client-b", "check", "shared-name");
  await f.store.releaseScope("client-b", "check", "lease");
  expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
});

// Kills: retain adding to the workspace's set instead of replacing it, so dropped files stay forever.
test("retain replaces the workspace's set", async () => {
  await using f = await contentFixture();
  const lease = leaseContentStore(f.store, "client-a", "check", "lease");
  await f.store.upload("client-a", "check", alpha, alpha.data);
  await f.store.upload("client-a", "check", bravo, bravo.data);
  await lease.retain([alpha, bravo]);
  expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
  await lease.retain([bravo]);
  expect(await f.store.collect()).toEqual({ removed: 1, bytes: alpha.size });
  expect(f.store.findMissing("client-a", "check", [alpha, bravo])).toEqual([
    { sha256: alpha.sha256, size: alpha.size },
  ]);
});

// Kills: reading a blob without holding it, so collection can unlink it mid-read.
test("collection during a read leaves the blob in place", async () => {
  const gate = latch();
  await using f = await contentFixture({
    read: async (path): Promise<Uint8Array> => {
      await gate.wait;
      return await nodeContentFiles.read(path);
    },
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const reading = f.store.read("client-a", "check", alpha.sha256);
  expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
  gate.open();
  expect(await reading).toEqual(alpha.data);
  expect(await f.store.collect()).toEqual({ removed: 1, bytes: alpha.size });
});

// Kills: materializing without holding the blob, so collection can unlink the source mid-copy.
test("collection during a materialization leaves the blob in place", async () => {
  const gate = latch();
  await using f = await contentFixture({
    clone: async (source, target): Promise<void> => {
      await gate.wait;
      await copyFile(source, target);
    },
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const placing = f.store.materialize("client-a", "check", alpha.sha256, `${f.root}/out`);
  expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
  gate.open();
  expect(await placing).toBe("reflink");
  expect(f.blobFiles()).toHaveLength(1);
});

// Kills: unlinking by digest rather than by file, which would delete a concurrent re-upload's copy.
test("an upload racing collection's unlink keeps its new copy", async () => {
  let raced = false;
  const live: { store?: ClientContentStore } = {};
  await using f = await contentFixture({
    remove: async (path): Promise<void> => {
      if (!raced && live.store !== undefined) {
        raced = true;
        expect(await live.store.upload("client-a", "check", alpha, alpha.data)).toBe("stored");
      }
      await nodeContentFiles.remove(path);
    },
  });
  live.store = f.store;
  await f.store.upload("client-a", "check", alpha, alpha.data);
  expect(await f.store.collect()).toEqual({ removed: 1, bytes: alpha.size });
  expect(raced).toBe(true);
  expect(f.blobFiles()).toHaveLength(1);
  expect(await f.store.read("client-a", "check", alpha.sha256)).toEqual(alpha.data);
  expect(f.table("content_unlinks")).toEqual([]);
});

// Kills: unlinking before unindexing, or forgetting the doomed file when an unlink fails or crashes.
test("an interrupted collection hides the blob and the next open finishes the unlink", async () => {
  await using f = await contentFixture({
    remove: (): Promise<void> => Promise.reject(new Error("crash")),
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  expect(await f.store.collect()).toEqual({ removed: 1, bytes: alpha.size });
  expect(f.blobFiles()).toHaveLength(1);
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
  expect(await refusal(f.store.read("client-a", "check", alpha.sha256))).toMatchObject({
    code: "not-found",
  });
  await f.reopen();
  expect(f.blobFiles()).toEqual([]);
  expect(f.table("content_unlinks")).toEqual([]);
});

// Kills: indexing a blob before its bytes are durable, or leaving a crashed write's file behind.
test("a crash mid-upload leaves no visible blob and the next open removes the partial file", async () => {
  const written = latch();
  await using f = await contentFixture({
    write: async (path): Promise<void> => {
      await writeFile(path, "alp");
      written.open();
      // The process dies here: the upload never finishes.
      await new Promise<never>(() => undefined);
    },
  });
  void f.store.upload("client-a", "check", alpha, alpha.data);
  await written.wait;
  expect(f.blobFiles()).toHaveLength(1);
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
  // A collection in the same process never touches a write still in flight.
  await f.store.collect();
  expect(f.blobFiles()).toHaveLength(1);
  await f.reopen();
  expect(f.blobFiles()).toEqual([]);
  expect(f.table("content_unlinks")).toEqual([]);
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
});

// Kills: an upload that fails after writing leaving its partial file until the next restart.
test("a failed upload removes its own partial file", async () => {
  await using f = await contentFixture({
    syncDirectory: (): Promise<void> => Promise.reject(new Error("EIO")),
  });
  expect(await refusal(f.store.upload("client-a", "check", alpha, alpha.data))).toMatchObject({
    message: "EIO",
  });
  expect(f.blobFiles()).toEqual([]);
  expect(f.table("content_unlinks")).toEqual([]);
  expect(f.table("content_blobs")).toEqual([]);
});

// Kills: two concurrent uploads of one digest both indexing, or the loser's copy never unlinked.
test("concurrent uploads of one digest index one copy", async () => {
  const gate = latch();
  await using f = await contentFixture({
    write: async (path, data): Promise<void> => {
      await nodeContentFiles.write(path, data);
      await gate.wait;
    },
  });
  const first = f.store.upload("client-a", "check", alpha, alpha.data);
  const second = f.store.upload("client-a", "check", alpha, alpha.data);
  gate.open();
  expect([await first, await second].sort()).toEqual(["present", "stored"]);
  expect(f.blobFiles()).toHaveLength(1);
  expect(f.table("content_unlinks")).toEqual([]);
});

// Kills: holders surviving a restart, which would pin a dead lease's blobs against collection.
test("opening the store releases every holder of the previous process", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data, { holder: "w", scope: "lease" });
  expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
  const store = await f.reopen();
  expect(f.table("content_refs")).toEqual([]);
  expect(await store.collect()).toEqual({ removed: 1, bytes: alpha.size });
});

// Kills: an unbounded pass, which would let one scheduled collection unlink an entire root at once.
test("a bounded collection removes at most its limit and leaves the rest for the next pass", async () => {
  await using f = await contentFixture();
  const charlie = blob("charlie");
  for (const entry of [alpha, bravo, charlie]) {
    await f.store.upload("client-a", "check", entry, entry.data);
  }
  expect((await f.store.collect({ limit: 2 })).removed).toBe(2);
  expect(f.blobFiles()).toHaveLength(1);
  expect((await f.store.collect({ limit: 2 })).removed).toBe(1);
  expect(f.blobFiles()).toEqual([]);
});

// Kills: a bounded pass whose unlink step walks every recorded file, so one scheduled pass unlinks
// a whole backlog of files on top of its limit.
test("a bounded collection unlinks at most its limit of recorded files", async () => {
  const disk = { failing: true };
  await using f = await contentFixture({
    remove: async (path): Promise<void> => {
      if (disk.failing) throw new Error("EIO");
      await nodeContentFiles.remove(path);
    },
  });
  for (const entry of [alpha, bravo, blob("charlie")]) {
    await f.store.upload("client-a", "check", entry, entry.data);
  }
  expect((await f.store.collect()).removed).toBe(3);
  expect(f.blobFiles()).toHaveLength(3);
  disk.failing = false;
  expect(await f.store.collectWhenIdle({ limit: 2 })).toEqual({ removed: 0, bytes: 0 });
  expect(f.blobFiles()).toHaveLength(1);
  expect(await f.store.collect({ limit: 2 })).toEqual({ removed: 0, bytes: 0 });
  expect(f.blobFiles()).toEqual([]);
  expect(f.table("content_unlinks")).toEqual([]);
});

// Kills: spending a bounded pass's unlinks on files recorded earlier before its own, so files
// whose removal keeps failing hold every newly collected blob's file on disk.
test("a bounded collection unlinks its own files before ones recorded earlier", async () => {
  const [stuckOne, stuckTwo, fresh] = [alpha, bravo, blob("charlie")].sort((a, b) =>
    a.sha256 < b.sha256 ? -1 : 1,
  );
  if (stuckOne === undefined || stuckTwo === undefined || fresh === undefined) {
    throw new Error("three blobs");
  }
  await using f = await contentFixture({
    remove: async (path): Promise<void> => {
      if ([stuckOne, stuckTwo].some(({ sha256 }) => path.includes(sha256))) throw new Error("EIO");
      await nodeContentFiles.remove(path);
    },
  });
  await f.store.upload("client-a", "check", stuckOne, stuckOne.data);
  await f.store.upload("client-a", "check", stuckTwo, stuckTwo.data);
  expect((await f.store.collect()).removed).toBe(2);
  await f.store.upload("client-a", "check", fresh, fresh.data);
  expect(await f.store.collect({ limit: 2 })).toEqual({ removed: 1, bytes: fresh.size });
  expect(f.blobFiles().filter((file) => file.includes(fresh.sha256))).toEqual([]);
  expect(f.blobFiles()).toHaveLength(2);
});

// Kills: reading a bounded pass's earlier recorded files from the start every time, so files whose
// removal keeps failing take every attempt and a removable file recorded behind them never leaves.
test("bounded collections reach recorded files behind ones whose removal keeps failing", async () => {
  const [stuckOne, stuckTwo, behind] = [alpha, bravo, blob("charlie")].sort((a, b) =>
    a.sha256 < b.sha256 ? -1 : 1,
  );
  if (stuckOne === undefined || stuckTwo === undefined || behind === undefined) {
    throw new Error("three blobs");
  }
  const disk = { failing: true };
  await using f = await contentFixture({
    remove: async (path): Promise<void> => {
      if (disk.failing || !path.includes(behind.sha256)) throw new Error("EIO");
      await nodeContentFiles.remove(path);
    },
  });
  for (const entry of [stuckOne, stuckTwo, behind]) {
    await f.store.upload("client-a", "check", entry, entry.data);
  }
  expect((await f.store.collect()).removed).toBe(3);
  expect(f.blobFiles()).toHaveLength(3);
  disk.failing = false;
  await f.store.collectWhenIdle({ limit: 2 });
  await f.store.collectWhenIdle({ limit: 2 });
  expect(f.blobFiles().filter((file) => file.includes(behind.sha256))).toEqual([]);
  expect(f.blobFiles()).toHaveLength(2);
});
