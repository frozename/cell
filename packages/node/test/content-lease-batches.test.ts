import type { ContentBlob } from "@cell/executor";

import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { leaseContentStore } from "../src/content-lease.js";
import { ClientContentStore, HOLD_BATCH } from "../src/content-store.js";
import {
  type ContentFixture,
  contentFixture,
  refusal,
  seedIndex,
  settles,
} from "./content-fixture.js";

const count = 4 * HOLD_BATCH + 7;

function heldDigests(f: ContentFixture): Set<unknown> {
  return new Set(f.table("content_refs").map(({ sha256 }) => sha256));
}

function holders(f: ContentFixture): Set<unknown> {
  return new Set(f.table("content_refs").map(({ holder }) => holder));
}

/** Runs `work` and calls `turn` in every turn of the event loop until it has ended. */
async function eachTurn(work: () => Promise<unknown>, turn: () => void): Promise<number> {
  let running = true;
  let turns = 0;
  const next = (): void => {
    if (!running) return;
    turns += 1;
    turn();
    setImmediate(next);
  };
  setImmediate(next);
  await work();
  running = false;
  return turns;
}

function missing(held: ReadonlySet<unknown>, blobs: readonly ContentBlob[]): number {
  return blobs.filter(({ sha256 }) => !held.has(sha256)).length;
}

// Kills: changing all the references of a set in one step, so a large workspace holds the event
// loop at each publish; or releasing the earlier set before the new one is held whole, so a
// collection between two batches takes a blob the published manifest names.
test("a retained set is replaced in batches and its blobs have a holder at every turn", async () => {
  await using f = await contentFixture();
  const blobs = await seedIndex(f, count, 1);
  const kept = blobs.slice(HOLD_BATCH);
  const lease = leaseContentStore(f.store, "client-a", "check", "lease");
  await lease.retain(blobs);
  let rows = f.table("content_refs").length;
  let most = 0;
  let unheld = 0;
  const collections: Promise<{ removed: number }>[] = [];
  const turns = await eachTurn(
    () => lease.retain(kept),
    () => {
      const now = f.table("content_refs").length;
      most = Math.max(most, Math.abs(now - rows));
      rows = now;
      unheld += missing(heldDigests(f), kept);
      collections.push(f.store.collect());
    },
  );
  expect(turns).toBeGreaterThanOrEqual(6);
  // One transaction adds or removes a batch; the last of one part and the first of the next can
  // fall into one turn.
  expect(most).toBeLessThanOrEqual(2 * HOLD_BATCH);
  expect(unheld).toBe(0);
  const removed = (await Promise.all(collections)).reduce((sum, one) => sum + one.removed, 0);
  await f.store.collect();
  expect(removed).toBeLessThanOrEqual(HOLD_BATCH);
  expect(f.store.findMissing("client-a", "check", kept)).toEqual([]);
  expect(f.store.findMissing("client-a", "check", blobs)).toHaveLength(HOLD_BATCH);
  expect(f.table("content_refs")).toHaveLength(kept.length);
});

// Kills: releasing an ingest's holds or an ended lease's holds in one step.
test("the holds of an ingest and of an ended lease are released in batches", async () => {
  await using f = await contentFixture();
  const blobs = await seedIndex(f, count, 1);
  const lease = leaseContentStore(f.store, "client-a", "check", "lease");
  for (const release of [
    (): Promise<void> => f.store.releaseHolder("client-a", "check", "ingest"),
    (): Promise<void> => lease.close(),
  ]) {
    f.store.pin("client-a", "check", blobs, { holder: "ingest", scope: "lease" });
    let rows = count;
    let most = 0;
    const turns = await eachTurn(release, () => {
      const now = f.table("content_refs").length;
      most = Math.max(most, rows - now);
      rows = now;
    });
    expect(turns).toBeGreaterThanOrEqual(3);
    expect(most).toBeLessThanOrEqual(HOLD_BATCH);
    expect(f.table("content_refs")).toEqual([]);
  }
});

// Kills: letting two sets be taken at the same time, so the earlier call ends last and its set
// stays, or both do.
test("sets retained at the same time end with the last one", async () => {
  await using f = await contentFixture();
  const blobs = await seedIndex(f, count, 1);
  const [first = { sha256: "", size: 0 }] = blobs;
  // The first batch of the earlier set holds nothing, so there is nothing yet to release of it.
  const absent = Array.from({ length: HOLD_BATCH }, (_, n): ContentBlob => {
    return { sha256: n.toString(16).padStart(64, "f"), size: 1 };
  });
  const lease = leaseContentStore(f.store, "client-a", "check", "lease");
  await Promise.all([lease.retain([...absent, ...blobs]), lease.retain([first])]);
  expect(heldDigests(f)).toEqual(new Set([first.sha256]));
  expect(holders(f).size).toBe(1);
});

// Kills: releasing the earlier set although the new one could not be taken whole, or leaving the
// part that was taken behind for good.
test("a set that cannot be taken whole leaves the earlier one held", async () => {
  await using f = await contentFixture();
  const blobs = await seedIndex(f, count, 1);
  const lease = leaseContentStore(f.store, "client-a", "check", "lease");
  await lease.retain(blobs);
  const pin = f.store.pin.bind(f.store);
  let calls = 0;
  const failing = spyOn(f.store, "pin").mockImplementation((...args) => {
    calls += 1;
    if (calls === 3) throw new Error("index unavailable");
    return pin(...args);
  });
  try {
    expect(await refusal(lease.retain(blobs))).toEqual(new Error("index unavailable"));
  } finally {
    failing.mockRestore();
  }
  expect(missing(heldDigests(f), blobs)).toBe(0);
  await lease.retain(blobs);
  expect(f.table("content_refs")).toHaveLength(count);
  expect(holders(f).size).toBe(1);
});

// Kills: going on holding blobs for a lease that has ended, which nothing would release.
test("a set still being taken when its lease ends holds nothing afterwards", async () => {
  await using f = await contentFixture();
  const blobs = await seedIndex(f, count, 1);
  const lease = leaseContentStore(f.store, "client-a", "check", "lease");
  const retaining = lease.retain(blobs);
  expect(await settles(() => f.table("content_refs").length > 0)).toBe(true);
  await lease.close();
  await retaining;
  await lease.retain(blobs);
  expect(f.table("content_refs")).toEqual([]);
});

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes("\n")) break;
  }
  return text.trim();
}

// Kills: a crash between two batches leaving a published blob that no holder references, holds the
// next open does not release, or an index that lost a blob.
test.each(["hold", "release"])(
  "a crash between two batches of the %s step leaves every blob held and recoverable",
  async (phase) => {
    await using f = await contentFixture();
    const blobs = await seedIndex(f, count, 1);
    f.store.close();
    const child = Bun.spawn({
      cmd: [Bun.argv[0] ?? "bun", join(import.meta.dir, "content-retain-child.ts"), f.root, phase],
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      expect(await firstLine(child.stdout)).toBe("between");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    expect(missing(heldDigests(f), blobs)).toBe(0);
    expect(holders(f).size).toBe(2);
    f.store = await ClientContentStore.open({ root: f.root });
    expect(f.table("content_refs")).toEqual([]);
    const lease = leaseContentStore(f.store, "client-a", "check", "lease");
    await lease.retain(blobs);
    expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
    expect(missing(heldDigests(f), blobs)).toBe(0);
    expect(holders(f).size).toBe(1);
  },
  { timeout: 30_000 },
);
