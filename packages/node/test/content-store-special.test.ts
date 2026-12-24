import { expect, test } from "bun:test";
import { copyFile, lstat, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ContentFiles } from "../src/content-files.js";

import { nodeContentFiles } from "../src/content-files.js";
import { blob, contentFixture, refusal } from "./content-fixture.js";

const alpha = blob("alpha");

type Special = "symlink" | "fifo" | "socket";

// Plants a non-regular entry at path. The decoy holds the expected bytes, so following a symlink
// to it would pass every digest check and only the entry type can tell it apart.
async function plant(path: string, kind: Special, decoy: string): Promise<() => void> {
  await rm(path, { force: true });
  await writeFile(decoy, alpha.data);
  if (kind === "symlink") {
    await symlink(decoy, path);
    return (): void => undefined;
  }
  if (kind === "fifo") {
    const made = Bun.spawn({ cmd: ["mkfifo", path], stdout: "ignore", stderr: "inherit" });
    expect(await made.exited).toBe(0);
    return (): void => undefined;
  }
  const listener = Bun.listen({ unix: path, socket: { data: (): undefined => undefined } });
  return (): void => {
    listener.stop(true);
  };
}

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

// Kills: indexing an upload without checking that its written entry is a regular file, so a later
// read or materialization opens a FIFO, a socket or a symlink in place of the blob.
test.each<Special>(["symlink", "fifo", "socket"])(
  "an upload whose written entry is a %s is refused and never indexed",
  async (kind) => {
    const stops: (() => void)[] = [];
    let decoy = "";
    await using f = await contentFixture({
      write: async (path): Promise<void> => {
        stops.push(await plant(path, kind, decoy));
      },
    });
    decoy = join(f.root, "decoy");
    try {
      expect(await refusal(f.store.upload("client-a", "check", alpha, alpha.data))).toMatchObject({
        code: "not-regular",
      });
    } finally {
      for (const stop of stops) stop();
    }
    expect(f.table("content_blobs")).toEqual([]);
    expect(f.table("content_unlinks")).toEqual([]);
    expect(f.blobFiles()).toEqual([]);
    expect(await readFile(decoy, "utf8")).toBe("alpha");
  },
);

const swappedBlob: [Special, string, Partial<ContentFiles>][] = (
  ["fifo", "symlink"] as const
).flatMap((kind): [Special, string, Partial<ContentFiles>][] => [
  [kind, "read", {}],
  [kind, "materialize", {}],
  [kind, "copy", { clone: (): Promise<void> => Promise.reject(errno("ENOTSUP")) }],
]);

// Kills: opening a stored blob without no-follow and non-blocking flags or without checking that it
// is a regular file, so a swapped-in FIFO blocks the store forever or a symlink redirects it.
test.each(swappedBlob)(
  "a stored blob swapped for a %s is dropped by %s without blocking or following it",
  async (kind, operation, files) => {
    await using f = await contentFixture(files);
    await f.store.upload("client-a", "check", alpha, alpha.data);
    const [stored] = f.blobFiles();
    if (stored === undefined) throw new Error("no blob file");
    await plant(join(f.root, "blobs", stored), kind, join(f.root, "decoy"));
    const target = join(f.root, "out");
    const attempt =
      operation === "read"
        ? f.store.read("client-a", "check", alpha.sha256)
        : f.store.materialize("client-a", "check", alpha.sha256, target);
    expect(await refusal(attempt)).toMatchObject({ code: "corrupt" });
    expect(await refusal(lstat(target))).toMatchObject({ code: "ENOENT" });
    expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
  },
);

function swapping(
  kind: Special,
  decoy: () => string,
  how: "reflink" | "copy",
): Partial<ContentFiles> {
  const swap = async (target: string): Promise<void> => {
    await plant(target, kind, decoy());
  };
  return how === "reflink"
    ? {
        clone: async (source, target): Promise<void> => {
          await copyFile(source, target);
        },
        rename: async (source, target): Promise<void> => {
          await nodeContentFiles.rename(source, target);
          await swap(target);
        },
      }
    : {
        clone: (): Promise<void> => Promise.reject(errno("ENOTSUP")),
        write: async (path, data): Promise<void> => {
          await nodeContentFiles.write(path, data);
          if (path.endsWith("/out")) await swap(path);
        },
      };
}

const swappedTarget: [Special, "reflink" | "copy"][] = [
  ["fifo", "reflink"],
  ["fifo", "copy"],
  ["symlink", "reflink"],
  ["symlink", "copy"],
];

// Kills: verifying a placed target by a path read that follows a symlink or blocks on a FIFO the
// workspace swapped in after placement, instead of refusing the swapped entry and removing it.
test.each(swappedTarget)(
  "a target swapped for a %s after a %s placement is removed and refused",
  async (kind, how) => {
    let decoy = "";
    await using f = await contentFixture(swapping(kind, () => decoy, how));
    decoy = join(f.root, "decoy");
    const { store } = f;
    await store.upload("client-a", "check", alpha, alpha.data);
    const target = join(f.root, "out");
    expect(
      await refusal(store.materialize("client-a", "check", alpha.sha256, target)),
    ).toMatchObject({ code: "target-changed" });
    expect(await refusal(lstat(target))).toMatchObject({ code: "ENOENT" });
    expect(await readFile(decoy, "utf8")).toBe("alpha");
    expect(store.findMissing("client-a", "check", [alpha])).toEqual([]);
    expect(await store.read("client-a", "check", alpha.sha256)).toEqual(alpha.data);
  },
);
