import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type CloneFilesystem, StoreClones } from "#linux-workspace-clone";

/** What the stand-in clone answers for a store file: its bytes, or the error code it refuses with. */
type Outcome = { readonly contents: string } | { readonly code: string };

interface Run {
  /** The result of `stage` for each entry, in order. */
  readonly staged: boolean[];
  /** The store files a clone was attempted for, in order. */
  readonly attempts: string[];
  readonly reflinked: number;
}

/**
 * Stages one batch whose entries name the given store files, through a filesystem whose clone
 * writes the store file's bytes or refuses with its code. Everything after the clone is real: the
 * staged file is opened, checked and digested as the helper does it.
 */
async function batch(outcomes: Record<string, Outcome>, entries: readonly string[]): Promise<Run> {
  const directory = await mkdtemp(join(tmpdir(), "cell-clone-refusals-"));
  const attempts: string[] = [];
  const fs: CloneFilesystem = {
    regularSource: () => Promise.resolve(true),
    cloneFile: async (source, _parentFd, name): Promise<void> => {
      attempts.push(source);
      const outcome = outcomes[source];
      if (outcome === undefined || "code" in outcome)
        throw Object.assign(new Error("clone refused"), { code: outcome?.code ?? "EIO" });
      await writeFile(join(directory, name), outcome.contents, { flag: "wx" });
    },
    openRegular: (_parentFd, name) => openSync(join(directory, name), "r"),
    entryStat: (fd) => Promise.resolve(fstatSync(fd, { bigint: true })),
    finishFile: () => Promise.resolve(),
    closeFd: (fd) => {
      closeSync(fd);
    },
    removeEntry: (_parentFd, name) => {
      rmSync(join(directory, typeof name === "string" ? name : name.toString()), { force: true });
      return true;
    },
  };
  try {
    const clones = new StoreClones(fs);
    const staged: boolean[] = [];
    for (const [index, source] of entries.entries()) {
      const contents = "contents of every store file";
      const file = {
        size: contents.length,
        mode: 0o640,
        mtime: 1000,
        source: { file: source, sha256: createHash("sha256").update(contents).digest("hex") },
      };
      staged.push(await clones.stage(-1, `entry-${String(index)}`, file, { uid: 0, gid: 0 }));
    }
    return { staged, attempts, reflinked: clones.reflinked };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const clones = { contents: "contents of every store file" };

// Kills: ending a batch's clones at the first refusal, so that one file the filesystem refuses
// for its own sake (EINVAL for a no-copy-on-write mismatch on btrfs) costs every later file its
// saving; or counting the refused file as staged instead of leaving it to the written bytes.
test("one refused file leaves the later files of the batch their clones", async () => {
  const run = await batch(
    { "/store/a": { code: "EINVAL" }, "/store/b": clones, "/store/c": clones },
    ["/store/a", "/store/b", "/store/c"],
  );
  expect(run).toEqual({
    staged: [false, true, true],
    attempts: ["/store/a", "/store/b", "/store/c"],
    reflinked: 2,
  });
});

// Kills: trying every file of a batch however many are refused, or stopping only after more than
// two different files were refused. Two refused files say the filesystem cannot clone.
test("refusals of two different store files end the batch's clones", async () => {
  const run = await batch(
    {
      "/store/a": { code: "ENOTSUP" },
      "/store/b": { code: "EINVAL" },
      "/store/c": { code: "EXDEV" },
      "/store/d": clones,
    },
    ["/store/a", "/store/b", "/store/c", "/store/d", "/store/d"],
  );
  expect(run).toEqual({
    staged: [false, false, false, false, false],
    attempts: ["/store/a", "/store/b"],
    reflinked: 0,
  });
});

// Kills: trying a refused store file again for each entry that names it, which leaves the
// refused attempts of a batch unbounded when many entries share one blob, or counting the same
// file's refusals as refusals of different files.
test("a refused store file is not tried again in the batch, and other files still are", async () => {
  const run = await batch({ "/store/a": { code: "EINVAL" }, "/store/b": clones }, [
    "/store/a",
    "/store/a",
    "/store/a",
    "/store/a",
    "/store/b",
  ]);
  expect(run).toEqual({
    staged: [false, false, false, false, true],
    attempts: ["/store/a", "/store/b"],
    reflinked: 1,
  });
});

// Kills: counting a failure that says nothing about the filesystem (EIO) as a refusal, so two
// such failures would end the batch's clones.
test("failures other than a refusal never end the batch's clones", async () => {
  const run = await batch({ "/store/c": clones }, ["/store/a", "/store/b", "/store/a", "/store/c"]);
  expect(run).toEqual({
    staged: [false, false, false, true],
    attempts: ["/store/a", "/store/b", "/store/a", "/store/c"],
    reflinked: 1,
  });
});
