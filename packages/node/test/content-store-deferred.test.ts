import { expect, spyOn, test } from "bun:test";

import { nodeContentFiles } from "../src/content-files.js";
import { ClientContentStore } from "../src/content-store.js";
import {
  blob,
  type ContentFixture,
  contentFixture,
  settles,
  unlinkPassEnds,
} from "./content-fixture.js";

// Unreferenced four-byte blobs: under a 10-byte cap the root indexes two of them at a time.
async function uploadUnreferenced(f: ContentFixture, count: number): Promise<void> {
  for (let n = 0; n < count; n += 1) {
    const entry = blob(`b${String(n).padStart(3, "0")}`);
    await f.store.upload("client-a", "check", entry, entry.data);
  }
}

function finished(f: ContentFixture): boolean {
  return f.blobFiles().length === 2 && f.table("content_unlinks").length === 0;
}

// Kills: leaving the files an over-cap ingest collected during a busy window on disk after the
// window closes, so a root with a cap and no collection schedule keeps every evicted blob's bytes
// until an operator collects or the store reopens.
test(
  "files an over-cap ingest left during a busy window leave once the window closes",
  async () => {
    await using f = await contentFixture({}, { maxBytes: 10 });
    const closeWindow = f.store.busyWindow();
    await uploadUnreferenced(f, 20);
    expect(f.table("content_blobs")).toHaveLength(2);
    expect(f.blobFiles()).toHaveLength(20);
    closeWindow();
    expect(await settles(() => finished(f))).toBe(true);
    expect(f.blobFiles()).toHaveLength(2);
    expect(f.table("content_unlinks")).toEqual([]);
  },
  { timeout: 20_000 },
);

// Kills: a deferred unlink pass that keeps unlinking after a sync apply opens its busy window, that
// never starts again when that window closes, or that stops after its first step of files.
test(
  "deferred unlinks pause for a busy window and finish after it closes",
  async () => {
    const watch: { store?: ClientContentStore; reopened?: () => void } = {};
    const window = { open: false, unlinksInside: 0 };
    await using f = await contentFixture(
      {
        remove: async (path): Promise<void> => {
          if (window.open) window.unlinksInside += 1;
          await nodeContentFiles.remove(path);
          if (watch.reopened === undefined && watch.store !== undefined) {
            watch.reopened = watch.store.busyWindow();
            window.open = true;
          }
        },
      },
      { maxBytes: 10 },
    );
    const closeWindow = f.store.busyWindow();
    await uploadUnreferenced(f, 70);
    watch.store = f.store;
    closeWindow();
    expect(await settles(() => watch.reopened !== undefined)).toBe(true);
    await Bun.sleep(50);
    expect(f.blobFiles()).toHaveLength(69);
    window.open = false;
    watch.reopened?.();
    expect(await settles(() => finished(f))).toBe(true);
    expect(window.unlinksInside).toBe(0);
  },
  { timeout: 30_000 },
);

// Kills: a deferred unlink pass that ends without looking again, so a file recorded behind its
// position during a window that opened and closed mid-pass stays on disk with nothing left to
// remove it.
test(
  "a file recorded behind a running deferred pass is removed too",
  async () => {
    const live: { store?: ClientContentStore } = {};
    const sorted = Array.from({ length: 6 }, (_, n) => blob(`c${String(n).padStart(3, "0")}`)).sort(
      (a, b) => (a.sha256 < b.sha256 ? -1 : 1),
    );
    const [lowest, late, ...others] = sorted;
    if (lowest === undefined || late === undefined) throw new Error("six blobs");
    let raced = false;
    await using f = await contentFixture(
      {
        remove: async (path): Promise<void> => {
          if (!raced && live.store !== undefined) {
            raced = true;
            // The upload evicts the blob with the lowest digest, whose file sorts before every file
            // the running pass has left to visit.
            const closeBrief = live.store.busyWindow();
            await live.store.upload("client-a", "check", late, late.data);
            closeBrief();
          }
          await nodeContentFiles.remove(path);
        },
      },
      { maxBytes: 10 },
    );
    const closeWindow = f.store.busyWindow();
    const last = others.pop();
    for (const entry of [...others, lowest, ...(last === undefined ? [] : [last])]) {
      await f.store.upload("client-a", "check", entry, entry.data);
    }
    expect(f.store.findMissing("client-a", "check", [lowest])).toEqual([]);
    live.store = f.store;
    closeWindow();
    expect(await settles(() => raced && finished(f))).toBe(true);
    expect(f.store.findMissing("client-a", "check", [lowest])).toHaveLength(1);
  },
  { timeout: 20_000 },
);

// Kills: a deferred unlink pass whose failure on a store closed under it escapes as an unhandled
// rejection, or that forgets the files it had not reached.
test("a store closed under a deferred unlink pass leaves the files to the next open", async () => {
  await using f = await contentFixture({}, { maxBytes: 10 });
  const closeWindow = f.store.busyWindow();
  await uploadUnreferenced(f, 20);
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    closeWindow();
    f.store.close();
    expect(await unlinkPassEnds(f.store)).toBe(true);
  } finally {
    log.mockRestore();
  }
  f.store = await ClientContentStore.open({ root: f.root, maxBytes: 10 });
  expect(finished(f)).toBe(true);
});

// Kills: a failed deferred unlink pass that leaves no trace, or one that logs the error, whose
// message can carry store-root paths.
test("a failed deferred unlink pass logs a fixed line and nothing of the error", async () => {
  await using f = await contentFixture({}, { maxBytes: 10 });
  const closeWindow = f.store.busyWindow();
  await uploadUnreferenced(f, 5);
  const logged = Promise.withResolvers<undefined>();
  const log = spyOn(console, "error").mockImplementation(() => {
    logged.resolve(undefined);
  });
  try {
    closeWindow();
    f.store.close();
    expect(
      await Promise.race([logged.promise, Bun.sleep(2000).then(() => "silent")]),
    ).toBeUndefined();
    expect(log.mock.calls).toEqual([["Content store unlink pass failed"]]);
  } finally {
    log.mockRestore();
  }
  f.store = await ClientContentStore.open({ root: f.root, maxBytes: 10 });
});

// Kills: running the first step of the deferred pass inside the call that closes the window, which
// puts an index query and the first removal on the sync apply's own path.
test("closing the last busy window removes nothing in its own turn", async () => {
  let removals = 0;
  await using f = await contentFixture(
    {
      remove: async (path): Promise<void> => {
        removals += 1;
        await nodeContentFiles.remove(path);
      },
    },
    { maxBytes: 10 },
  );
  const closeWindow = f.store.busyWindow();
  await uploadUnreferenced(f, 5);
  closeWindow();
  expect(removals).toBe(0);
  expect(await settles(() => finished(f))).toBe(true);
  expect(removals).toBe(3);
});
