import { expect, test } from "bun:test";
import { join } from "node:path";

import { ClientContentStore } from "../src/content-store.js";
import { blob, contentFixture, refusal } from "./content-fixture.js";

const alpha = blob("alpha");
const holder = { holder: "w", scope: "lease" };

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes("\n")) break;
  }
  return text.trim();
}

// Kills: opening a root another store already owns, so its startup recovery deletes live holds.
test("a second open of a root in use is refused and leaves the owner's holds alone", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data, holder);
  expect(await refusal(ClientContentStore.open({ root: f.root }))).toMatchObject({
    name: "ContentStoreRefusal",
    code: "store-in-use",
  });
  expect(f.table("content_refs")).toHaveLength(1);
  expect(await f.store.collect()).toEqual({ removed: 0, bytes: 0 });
  // Closing hands the root over; the next owner releases the previous holds as before.
  const store = await f.reopen();
  expect(f.table("content_refs")).toEqual([]);
  expect(await store.collect()).toEqual({ removed: 1, bytes: alpha.size });
});

// Kills: a lock that only works inside one process, or one that a dead owner never gives up.
test("another process cannot open a root in use, and its death frees the root", async () => {
  await using f = await contentFixture();
  f.store.close();
  const child = Bun.spawn({
    cmd: [Bun.argv[0] ?? "bun", join(import.meta.dir, "content-store-child.ts"), f.root],
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    expect(await firstLine(child.stdout)).toBe("ready");
    expect(await refusal(ClientContentStore.open({ root: f.root }))).toMatchObject({
      code: "store-in-use",
    });
    expect(f.table("content_refs")).toHaveLength(1);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  f.store = await ClientContentStore.open({ root: f.root });
  expect(f.table("content_refs")).toEqual([]);
});
