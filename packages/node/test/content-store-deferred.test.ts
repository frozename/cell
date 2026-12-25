import { expect, test } from "bun:test";

import type { ClientContentStore } from "../src/content-store.js";

import { nodeContentFiles } from "../src/content-files.js";
import { blob, type ContentFixture, contentFixture, settles } from "./content-fixture.js";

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
