import type { ManifestEntry } from "@cell/contract";
import type { ContentPin, InspectedEntry, WorkspaceContentStore } from "@cell/executor";

import { KeyedMap } from "@cell/contract/untrusted";
import { checkedInspection, revalidateWorkspaceTree, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";

import { neededEntries } from "#lease-git-in";
import { sameFiles, sizesByPath } from "#lease-wanted-files";
import { planWithContent } from "#workspace-content";
import { classifyInspection } from "#workspace-inspection";
import { installOrder } from "#workspace-parent-times";

import { largestStep, turnsDuring } from "./turns.js";

const largest = 100_000;
const names = Array.from({ length: largest }, (_, index) => `e${String(index)}`);
const sha256 = "a".repeat(64);
const files = names.map((path): ManifestEntry => {
  return { path, type: "file", size: 1, mtime: 0, mode: 0o644, sha256 };
});
const directories = names.map((path): ManifestEntry => {
  return { path, type: "directory", size: 0, mtime: 0, mode: 0o755 };
});
const sizes = new KeyedMap(files.map(({ path, size }) => [path, size]));
const entry = { type: "file", size: 0, mtime: "0", mode: 0o644, sparse: false };
const data = new Uint8Array();
const archive = new KeyedMap(names.map((path) => [path, { ...entry, path, data }]));

let pinned = 0;
const store: WorkspaceContentStore = {
  pin(blobs): ContentPin {
    pinned += 1;
    return {
      held: new Set(blobs.map((blob) => blob.sha256)),
      read: () => Promise.reject(new Error("not read here")),
      release(): void {
        pinned -= 1;
      },
    };
  },
  ingest: () => Promise.reject(new Error("not used here")),
  retain: () => Promise.resolve(),
  busy: () => () => undefined,
};

type Work = (pacer: WorkPacer) => Promise<unknown>;

const loops: readonly [string, Work, (result: unknown) => void][] = [
  [
    "recording the files an inspection is asked for",
    (pacer): Promise<unknown> => sizesByPath(files, pacer),
    (result): void => {
      expect(result).toHaveProperty("size", largest);
    },
  ],
  [
    "comparing the files an inspection was asked for",
    (pacer): Promise<unknown> => sameFiles(sizes, files, pacer),
    (result): void => {
      expect(result).toBe(true);
    },
  ],
  [
    "taking the entries an import needs",
    (pacer): Promise<unknown> => neededEntries([...names, "absent"], archive, pacer),
    (result): void => {
      expect((result as { path: string }[]).map(({ path }) => path)).toEqual(names);
    },
  ],
  [
    "leaving out the files the store holds",
    (pacer): Promise<unknown> =>
      planWithContent({ planId: "plan", need: names, remove: [] }, files, store, pacer),
    (result): void => {
      expect(result).toMatchObject({ response: { need: [] }, supplied: files });
      pinned = 0;
    },
  ],
  [
    "adding the directories of removed files",
    async (pacer): Promise<unknown> => {
      const removed = names.map((path) => `${path}/gone`);
      return await installOrder(directories, [], [], removed, pacer);
    },
    (result): void => {
      expect((result as { path: string }[]).map(({ path }) => path)).toEqual(names.toSorted());
    },
  ],
  [
    "collecting directories past the path limits",
    (pacer): Promise<unknown> => {
      const rows = names.map((name): InspectedEntry => {
        return { path: name.padEnd(256, "d"), type: "directory", mtimeNs: 0n, mode: 0o755 };
      });
      return classifyInspection(checkedInspection(rows), pacer);
    },
    (result): void => {
      expect(result).toMatchObject({ entries: [], stale: { length: largest } });
    },
  ],
  [
    "reading the links of a retained tree",
    (pacer): Promise<unknown> => {
      const rows = names.map((path): InspectedEntry => {
        return { path, type: "symlink", mtimeNs: 0n, link: "none" };
      });
      return revalidateWorkspaceTree(checkedInspection(rows), [], [], () => false, pacer);
    },
    (result): void => {
      expect(result).toMatchObject({ verdict: "drift" });
    },
  ],
];

// Kills: a loop over the largest number of entries that looks up or stores them without a yield, or
// one that loses an entry where it yields.
test.each(loops)("%s yields at a bounded interval", async (_label, work, check) => {
  const { outcome, turns } = await turnsDuring(() => work(new WorkPacer(() => undefined)));
  check(outcome);
  expect(turns).toBeGreaterThanOrEqual(Math.floor(largest / 256));
  const step = await largestStep(() => work(new WorkPacer(() => undefined)));
  expect(step).toBeGreaterThan(0);
  expect(step).toBeLessThan(largest / 5);
  pinned = 0;
});

// Kills: going on after the check a yield ends with has thrown, or leaving blobs pinned then.
test.each(loops)("%s ends at the yield whose check throws", async (_label, work) => {
  let yields = 0;
  await work(
    new WorkPacer(() => {
      yields += 1;
    }),
  );
  for (const last of [1, Math.ceil(yields / 2), yields]) {
    const ended = new Error("ended");
    let checks = 0;
    pinned = 0;
    const outcome = await work(
      new WorkPacer(() => {
        checks += 1;
        if (checks === last) throw ended;
      }),
    ).catch((error: unknown) => error);
    expect(outcome).toBe(ended);
    expect(checks).toBe(last);
    expect(pinned).toBe(0);
  }
});

// Kills: comparing only the number of files, or only some of their sizes.
test("the files of an inspection are the same only with every path and size", async () => {
  const pacer = new WorkPacer(() => undefined);
  const wanted = [
    { path: "a", size: 1 },
    { path: "b", size: 2 },
  ];
  const held = await sizesByPath(wanted, pacer);
  expect(await sameFiles(held, wanted.toReversed(), pacer)).toBe(true);
  expect(await sameFiles(undefined, wanted, pacer)).toBe(false);
  expect(await sameFiles(undefined, [], pacer)).toBe(false);
  expect(await sameFiles(held, wanted.slice(1), pacer)).toBe(false);
  expect(
    await sameFiles(
      held,
      [
        { path: "a", size: 1 },
        { path: "b", size: 3 },
      ],
      pacer,
    ),
  ).toBe(false);
  expect(
    await sameFiles(
      held,
      [
        { path: "a", size: 1 },
        { path: "c", size: 2 },
      ],
      pacer,
    ),
  ).toBe(false);
});
