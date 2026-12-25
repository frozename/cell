import { expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { nodeContentFiles } from "../src/content-files.js";
import { blob, contentFixture, refusal } from "./content-fixture.js";

const alpha = blob("alpha");

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

// Kills: treating every lstat failure on the clone source as a swapped entry, so a transient I/O
// or permission error drops and unlinks an intact blob as corrupt.
test.each(["EIO", "EACCES"])(
  "a %s checking the clone source surfaces as itself and keeps the blob",
  async (code) => {
    const failing = { on: false };
    await using f = await contentFixture({
      regular: async (path): Promise<boolean> =>
        failing.on ? await Promise.reject(errno(code)) : await nodeContentFiles.regular(path),
    });
    await f.store.upload("client-a", "check", alpha, alpha.data);
    failing.on = true;
    const target = join(f.root, "out");
    expect(
      await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
    ).toMatchObject({ code });
    failing.on = false;
    expect(f.table("content_unlinks")).toEqual([]);
    expect(f.store.findMissing("client-a", "check", [alpha])).toEqual([]);
    expect(f.blobFiles()).toHaveLength(1);
    expect(await f.store.read("client-a", "check", alpha.sha256)).toEqual(alpha.data);
  },
);

// Kills: dropping the gate that drops a clone source that is gone, so a missing blob file stays
// indexed and every later plan is offered a blob the store cannot supply.
test("a clone source that is gone is still dropped as corrupt", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const [stored] = f.blobFiles();
  await rm(join(f.root, "blobs", stored ?? "missing"));
  expect(
    await refusal(f.store.materialize("client-a", "check", alpha.sha256, join(f.root, "out"))),
  ).toMatchObject({ code: "corrupt" });
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
});

// Kills: cleaning a target swapped for a directory with a plain file removal, which throws an
// EISDIR-style error instead of reporting target-changed and leaves the directory behind.
test("a placed target swapped for an empty directory is removed and reported as changed", async () => {
  await using f = await contentFixture({
    read: async (path): Promise<Uint8Array> => {
      if (path.endsWith("/out")) {
        await rm(path);
        await mkdir(path);
      }
      return await nodeContentFiles.read(path);
    },
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const target = join(f.root, "out");
  expect(
    await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
  ).toMatchObject({ code: "target-changed" });
  expect(await refusal(stat(target))).toMatchObject({ code: "ENOENT" });
  expect(f.store.findMissing("client-a", "check", [alpha])).toEqual([]);
});

// Kills: recursively deleting a directory the workspace swapped in, or failing with a removal error
// instead of refusing cleanly with target-changed.
test("a placed target swapped for a non-empty directory is refused as changed and left alone", async () => {
  await using f = await contentFixture({
    read: async (path): Promise<Uint8Array> => {
      if (path.endsWith("/out")) {
        await rm(path);
        await mkdir(path);
        await writeFile(join(path, "kept"), "workspace");
      }
      return await nodeContentFiles.read(path);
    },
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const target = join(f.root, "out");
  expect(
    await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
  ).toMatchObject({ code: "target-changed" });
  expect(await readFile(join(target, "kept"), "utf8")).toBe("workspace");
  expect(f.store.findMissing("client-a", "check", [alpha])).toEqual([]);
});
