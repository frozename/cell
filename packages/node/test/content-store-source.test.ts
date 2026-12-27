import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type LeaseState,
  type SuppliedContent,
  WorkspaceSync,
} from "@cell/executor";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { leaseContentStore } from "../src/content-lease.js";
import { blob, contentFixture } from "./content-fixture.js";

const active = (): LeaseState => ({ state: "active", expiresAt: 10_000 });

function file(path: string, text: string): ManifestEntry {
  const { sha256, size } = blob(text);
  return { path, type: "file", size, mtime: 2000, mode: 0o644, sha256 };
}

function archived(path: string, text: string): ArchiveEntry {
  const { size, data } = blob(text);
  return { path, type: "file", size, mtime: "2.000", mode: 0o644, data, sparse: false };
}

// Kills: a store that names its files without the opt-in, so an unconfigured node starts handing
// host paths to the installer, or one that counts placements it never offered.
test("a store opened without the opt-in names no file and counts nothing", async () => {
  await using f = await contentFixture();
  const kept = blob("kept");
  await f.store.upload("client-a", "check", kept, kept.data);
  expect(f.store.source("client-a", "check", kept.sha256)).toBeUndefined();
  const pin = leaseContentStore(f.store, "client-a", "check", "lease-1").pin([kept]);
  expect(pin.source?.(kept.sha256)).toBeUndefined();
  pin.release();
  f.store.placed({ reflink: 3, copy: 4 });
  expect(f.store.placements()).toBeUndefined();
});

// Kills: naming a file for a digest this client's store does not index (another client's blob, an
// absent or malformed digest), or a path that is not the indexed blob's own regular file.
test("a store opened with the opt-in names only this client's own blob file", async () => {
  await using f = await contentFixture({}, { reflink: true });
  const kept = blob("kept");
  await f.store.upload("client-a", "check", kept, kept.data);
  const source = f.store.source("client-a", "check", kept.sha256);
  if (source === undefined) throw new Error("no source named");
  expect(relative(join(f.root, "blobs"), source)).toBe(f.blobFiles()[0] ?? "");
  expect((await lstat(source)).isFile()).toBe(true);
  expect(
    createHash("sha256")
      .update(await readFile(source))
      .digest("hex"),
  ).toBe(kept.sha256);
  expect(f.store.source("client-b", "check", kept.sha256)).toBeUndefined();
  expect(f.store.source("client-a", "build", kept.sha256)).toBeUndefined();
  expect(f.store.source("client-a", "check", blob("absent").sha256)).toBeUndefined();
  expect(f.store.source("client-a", "check", "../../content.sqlite")).toBeUndefined();
  expect(f.store.source("", "check", kept.sha256)).toBeUndefined();
});

// Kills: losing or resetting the counts between applies, or accepting a count that is not a
// non-negative safe integer into the total an operator reads.
test("placements accumulate over applies and ignore a malformed report", async () => {
  await using f = await contentFixture({}, { reflink: true });
  expect(f.store.placements()).toEqual({ reflink: 0, copy: 0 });
  f.store.placed({ reflink: 2, copy: 1 });
  f.store.placed({ reflink: 0, copy: 4 });
  for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    f.store.placed({ reflink: bad, copy: 1 });
    f.store.placed({ reflink: 1, copy: bad });
  }
  expect(f.store.placements()).toEqual({ reflink: 2, copy: 5 });
});

function recordingSync(
  content: ReturnType<typeof leaseContentStore>,
  reflinked: number,
): { sync: WorkspaceSync; offered: (SuppliedContent | undefined)[] } {
  const offered: (SuppliedContent | undefined)[] = [];
  let id = 0;
  const sync = WorkspaceSync.restore(
    { manifest: [], ready: true },
    {
      now: () => 0,
      nextId: () => `plan${String(++id)}`,
      applier: {
        removeEntries: () => Promise.resolve(),
        installEntries: (_entries, _signal, supplied): Promise<void> => {
          offered.push(supplied);
          supplied?.placed(reflinked);
          return Promise.resolve();
        },
      },
      publish: () => Promise.resolve({ commit: () => true }),
      content,
    },
  );
  return { sync, offered };
}

async function applyKept(sync: WorkspaceSync, texts: readonly string[]): Promise<void> {
  const plan = await sync.plan(
    "lease-1",
    active,
    texts.map((text) => file(text, text)),
  );
  expect(plan.need).toEqual([]);
  await sync.apply("lease-1", active, new AbortController().signal, plan.planId, 1024, {
    read: () => Promise.resolve({ entries: [] as ArchiveEntry[], bytes: 1024 }),
  });
}

// Kills: a lease view that never offers the store's files to the applier, offers a file that does
// not hold the planned bytes, or drops the applier's report instead of counting it.
test("a lease of an opted-in store offers its blob files and counts how they were placed", async () => {
  await using f = await contentFixture({}, { reflink: true });
  const texts = ["one", "two", "three"];
  for (const text of [...texts, "four"]) {
    const stored = blob(text);
    await f.store.upload("client-a", "check", stored, stored.data);
  }
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const { sync, offered } = recordingSync(
      leaseContentStore(f.store, "client-a", "check", "lease-1"),
      2,
    );
    await applyKept(sync, texts);
    const sources = offered[0]?.sources ?? new Map<string, never>();
    expect([...sources.keys()].sort()).toEqual([...texts].sort());
    for (const text of texts) {
      const named = sources.get(text);
      expect(named?.sha256).toBe(blob(text).sha256);
      expect(await readFile(named?.file ?? "", "utf8")).toBe(text);
    }
    expect(f.store.placements()).toEqual({ reflink: 2, copy: 1 });
    // One line an apply that copied, counts only: never a digest or a path.
    expect(logged.mock.calls).toEqual([
      ["Content store copied 1 of 3 supplied files it offered for a clone"],
    ]);
    // The applier's report of two is held to the one file this apply offered.
    await applyKept(sync, ["four"]);
    expect(f.store.placements()).toEqual({ reflink: 3, copy: 1 });
    expect(logged.mock.calls).toHaveLength(1);
  } finally {
    logged.mockRestore();
  }
});

// Kills: the default lease view offering store files, so an applier is called with an argument,
// and may read a host path, on a node that never opted in.
test("a lease of a store without the opt-in calls the applier exactly as before", async () => {
  await using f = await contentFixture();
  const stored = blob("one");
  await f.store.upload("client-a", "check", stored, stored.data);
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const { sync, offered } = recordingSync(
      leaseContentStore(f.store, "client-a", "check", "lease-1"),
      1,
    );
    await applyKept(sync, ["one"]);
    expect(offered).toEqual([undefined]);
    expect(f.store.placements()).toBeUndefined();
    expect(logged.mock.calls).toEqual([]);
  } finally {
    logged.mockRestore();
  }
});

// Kills: an upload in the same apply being offered a store file: only what the plan's pin held
// and verified is offered, so a blob stored after the plan is written from its uploaded bytes.
test("an uploaded file is never offered a store file", async () => {
  await using f = await contentFixture({}, { reflink: true });
  const stored = blob("kept");
  await f.store.upload("client-a", "check", stored, stored.data);
  const { sync, offered } = recordingSync(
    leaseContentStore(f.store, "client-a", "check", "lease-1"),
    1,
  );
  const plan = await sync.plan("lease-1", active, [file("kept", "kept"), file("new", "uploaded")]);
  expect(plan.need).toEqual(["new"]);
  await sync.apply("lease-1", active, new AbortController().signal, plan.planId, 1024, {
    read: () => Promise.resolve({ entries: [archived("new", "uploaded")], bytes: 1024 }),
  });
  expect([...(offered[0]?.sources.keys() ?? [])]).toEqual(["kept"]);
  expect(f.store.placements()).toEqual({ reflink: 1, copy: 0 });
});
