import { expect, test } from "bun:test";
import { copyFile, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { nodeContentFiles } from "../src/content-files.js";
import { blob, bytes, contentFixture, refusal } from "./content-fixture.js";

const alpha = blob("alpha");

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function blobPath(root: string, files: readonly string[]): string {
  const [first] = files;
  if (first === undefined) throw new Error("no blob file");
  return join(root, "blobs", first);
}

// Kills: falling back on a clone failure that is not a missing reflink capability, or not at all.
test("materialization falls back to a byte copy only when the filesystem cannot reflink", async () => {
  const copies: string[] = [];
  for (const code of ["ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL", "ENOSYS", "ENOTTY"]) {
    await using f = await contentFixture({
      clone: (): Promise<void> => Promise.reject(errno(code)),
      write: async (path, data): Promise<void> => {
        if (path.endsWith("/out")) copies.push(code);
        await nodeContentFiles.write(path, data);
      },
    });
    await f.store.upload("client-a", "check", alpha, alpha.data);
    const target = join(f.root, "out");
    expect(await f.store.materialize("client-a", "check", alpha.sha256, target)).toBe("copy");
    expect(await readFile(target, "utf8")).toBe("alpha");
    expect(f.blobFiles()).toHaveLength(1);
  }
  expect(copies).toHaveLength(6);
  await using f = await contentFixture({
    clone: (): Promise<void> => Promise.reject(errno("EACCES")),
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const target = join(f.root, "out");
  expect(
    await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
  ).toMatchObject({ code: "EACCES" });
  expect(await refusal(stat(target))).toMatchObject({ code: "ENOENT" });
});

// Kills: reporting a copy when the clone succeeded, or leaving the private stage behind.
test("a successful clone is reported as a reflink and its stage is gone", async () => {
  const clones: string[] = [];
  await using f = await contentFixture({
    clone: async (source, target): Promise<void> => {
      clones.push(target);
      await copyFile(source, target);
    },
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const target = join(f.root, "out");
  expect(await f.store.materialize("client-a", "check", alpha.sha256, target)).toBe("reflink");
  // The clone never targets the caller's path: a forced clone may follow a symlink there.
  expect(clones).toHaveLength(1);
  expect(clones[0]?.startsWith(`${f.root}/blobs/`)).toBe(true);
  expect(await readFile(target, "utf8")).toBe("alpha");
  expect(f.blobFiles()).toHaveLength(1);
  expect(f.table("content_unlinks")).toEqual([]);
});

// Kills: failing a materialization whose target sits on another filesystem than the store.
test("a target on another filesystem than the store gets a byte copy", async () => {
  await using f = await contentFixture({
    rename: (): Promise<void> => Promise.reject(errno("EXDEV")),
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const target = join(f.root, "out");
  expect(await f.store.materialize("client-a", "check", alpha.sha256, target)).toBe("copy");
  expect(await readFile(target, "utf8")).toBe("alpha");
  expect(f.blobFiles()).toHaveLength(1);
});

// Kills: leaving a crashed clone's stage on disk forever instead of recording it for the next open.
test("a crash mid-clone leaves a stage the next open removes", async () => {
  const cloned = Promise.withResolvers<undefined>();
  await using f = await contentFixture({
    clone: async (source, target): Promise<void> => {
      await copyFile(source, target);
      cloned.resolve(undefined);
      await new Promise<never>(() => undefined);
    },
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  void f.store.materialize("client-a", "check", alpha.sha256, join(f.root, "out"));
  await cloned.promise;
  expect(f.blobFiles()).toHaveLength(2);
  await f.reopen();
  expect(f.blobFiles()).toHaveLength(1);
  expect(await f.store.read("client-a", "check", alpha.sha256)).toEqual(alpha.data);
});

// Kills: materializing by hard link, which would let one workspace's write change the shared blob.
test("a materialized file is independent of the stored blob on the real filesystem", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const source = blobPath(f.root, f.blobFiles());
  const target = join(f.root, "out");
  expect(["reflink", "copy"]).toContain(
    await f.store.materialize("client-a", "check", alpha.sha256, target),
  );
  const [stored, placed] = await Promise.all([stat(source), stat(target)]);
  expect(placed.ino).not.toBe(stored.ino);
  expect([placed.nlink, stored.nlink]).toEqual([1, 1]);
  await writeFile(target, "mutated");
  expect(await readFile(source, "utf8")).toBe("alpha");
  expect(await f.store.read("client-a", "check", alpha.sha256)).toEqual(alpha.data);
});

// Kills: overwriting an existing target or following a planted symlink at the target path.
test("materialization never replaces or follows an existing target", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const existing = join(f.root, "existing");
  await writeFile(existing, "keep");
  expect(
    await refusal(f.store.materialize("client-a", "check", alpha.sha256, existing)),
  ).toMatchObject({ code: "EEXIST" });
  expect(await readFile(existing, "utf8")).toBe("keep");
  const link = join(f.root, "link");
  const victim = join(f.root, "victim");
  await symlink(victim, link);
  expect(await refusal(f.store.materialize("client-a", "check", alpha.sha256, link))).toMatchObject(
    {
      code: "EEXIST",
    },
  );
  expect(await refusal(stat(victim))).toMatchObject({ code: "ENOENT" });
});

// Kills: accepting a relative or unnormalized target that could resolve outside the caller's directory.
test("a relative or unnormalized target is refused", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  for (const target of ["out", `${f.root}/a/../out`, `${f.root}//out`]) {
    expect(
      await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
    ).toMatchObject({ code: "invalid-target" });
  }
});

// Kills: leaving a target whose bytes do not match the digest, or keeping the corrupt blob indexed.
test("a materialized file that fails verification is removed and the blob dropped", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  // The stored blob rots on disk after upload, so its clone carries the same wrong bytes.
  await writeFile(blobPath(f.root, f.blobFiles()), bytes("alphb"));
  const target = join(f.root, "out");
  expect(
    await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
  ).toMatchObject({ code: "corrupt" });
  expect(await refusal(stat(target))).toMatchObject({ code: "ENOENT" });
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
});

// Kills: dropping an intact stored blob because the target changed after it was placed.
test("a target rewritten before verification is removed but the intact blob is kept", async () => {
  await using f = await contentFixture({
    read: async (path): Promise<Uint8Array> =>
      path.endsWith("/out") ? bytes("rewritten") : await nodeContentFiles.read(path),
  });
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const target = join(f.root, "out");
  expect(
    await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
  ).toMatchObject({ code: "target-changed" });
  expect(await refusal(stat(target))).toMatchObject({ code: "ENOENT" });
  expect(f.store.findMissing("client-a", "check", [alpha])).toEqual([]);
  expect(await f.store.read("client-a", "check", alpha.sha256)).toEqual(alpha.data);
});

// Kills: reporting every failure to read the placed target back as a workspace race, so an I/O or
// permission error surfaces as target-changed instead of as itself.
test.each(["EIO", "EACCES"])(
  "a %s reading the placed target back surfaces as itself",
  async (code) => {
    await using f = await contentFixture({
      read: async (path): Promise<Uint8Array> =>
        path.endsWith("/out")
          ? await Promise.reject(errno(code))
          : await nodeContentFiles.read(path),
    });
    await f.store.upload("client-a", "check", alpha, alpha.data);
    const target = join(f.root, "out");
    expect(
      await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
    ).toMatchObject({ code });
    // A target that could not be verified is still never left behind.
    expect(await refusal(stat(target))).toMatchObject({ code: "ENOENT" });
    expect(f.store.findMissing("client-a", "check", [alpha])).toEqual([]);
  },
);
