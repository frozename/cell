import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  SyncLeaseInvalid,
  SyncReject,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const data = new TextEncoder().encode("a");
const file: ManifestEntry = {
  path: "a",
  type: "file",
  size: 1,
  mtime: 1000,
  mode: 0o644,
  sha256: createHash("sha256").update(data).digest("hex"),
};
const entry: ArchiveEntry = {
  path: "a",
  type: "file",
  size: 1,
  mtime: "1.0009",
  mode: 0o644,
  data,
  sparse: false,
};

function fixture(initial: ManifestEntry[] = []): {
  sync: WorkspaceSync;
  calls: { uploads: readonly ArchiveEntry[]; removes: readonly string[] }[];
  advance: (value: number) => void;
} {
  let now = 0;
  let id = 0;
  const calls: { uploads: readonly ArchiveEntry[]; removes: readonly string[] }[] = [];
  const sync = new WorkspaceSync(
    () => now,
    () => `plan${String(++id)}`,
    {
      apply(uploads, removes): Promise<void> {
        calls.push({ uploads, removes });
        return Promise.resolve();
      },
    },
    () => Promise.resolve(),
    initial,
    true,
  );
  return {
    sync,
    calls,
    advance: (value: number): void => {
      now = value;
    },
  };
}
function reader(entries: ArchiveEntry[], bytes = 10): ArchiveReader {
  return {
    read(): Promise<{ entries: ArchiveEntry[]; bytes: number }> {
      return Promise.resolve({ entries, bytes });
    },
  };
}

async function failure(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
    return undefined;
  } catch (error) {
    return error;
  }
}

// Kills: omitting a new file from the plan.
test("plans a new file", () => {
  const { sync } = fixture();
  expect(sync.plan("lease", 100, [file]).need).toEqual(["a"]);
});

// Kills: failing to forward removals or publish readiness after successful mutation.
test("applies validated uploads and all removals", async () => {
  const { sync, calls } = fixture([{ ...file, path: "old" }]);
  const plan = sync.plan("lease", 100, [file]);
  expect(await sync.apply("lease", plan.planId, 10, reader([entry]))).toEqual({
    applied: 1,
    bytes: 10,
  });
  expect(calls).toEqual([{ uploads: [entry], removes: ["old"] }]);
  expect(sync.isReady()).toBe(true);
});

// Kills: allowing an old, wrong-lease, expired or already consumed plan.
test("binds plans to the latest lease and expiry and consumes them", async () => {
  const { sync, calls, advance } = fixture();
  const old = sync.plan("lease", 100, [file]);
  const next = sync.plan("lease", 100, [file]);
  expect(await failure(sync.apply("lease", old.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  expect(await failure(sync.apply("other", next.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  await sync.apply("lease", next.planId, 10, reader([entry]));
  expect(await failure(sync.apply("lease", next.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  const expired = sync.plan("lease", 100, [file]);
  advance(100);
  expect(await failure(sync.apply("lease", expired.planId, 10, reader([])))).toBeInstanceOf(
    SyncLeaseInvalid,
  );
  expect(calls).toHaveLength(1);
});

// Kills: applying partial, unsafe, mismatched, or extra archive entries.
test("rejects invalid archives before calling the applier", async () => {
  const variants: ArchiveEntry[][] = [
    [],
    [entry, entry],
    [{ ...entry, path: "../a" }],
    [{ ...entry, path: "/a" }],
    [{ ...entry, path: "a//b" }],
    [{ ...entry, type: "symlink" }],
    [{ ...entry, type: "hardlink" }],
    [{ ...entry, type: "device" }],
    [{ ...entry, sparse: true }],
    [{ ...entry, size: 2 }],
    [{ ...entry, mtime: "1.001" }],
    [{ ...entry, mtime: "bad" }],
    [{ ...entry, mode: 0o600 }],
    [{ ...entry, data: new Uint8Array([98]) }],
  ];
  const { sync, calls } = fixture();
  for (const entries of variants) {
    const plan = sync.plan("lease", 100, [file]);
    expect(await failure(sync.apply("lease", plan.planId, 10, reader(entries)))).toBeInstanceOf(
      SyncReject,
    );
  }
  const plan = sync.plan("lease", 100, [file]);
  expect(await failure(sync.apply("lease", plan.planId, 11, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  expect(calls).toHaveLength(0);
});

// Kills: leaving a partially mutated workspace ready or reusing its old plan.
test("invalidates readiness after a failed mutation and recovers on a new sync", async () => {
  let fail = true;
  let id = 0;
  const sync = new WorkspaceSync(
    () => 0,
    () => `plan${String(++id)}`,
    {
      apply(): Promise<void> {
        return fail ? Promise.reject(new Error("failed")) : Promise.resolve();
      },
    },
    () => Promise.resolve(),
    [],
    true,
  );
  const plan = sync.plan("lease", 100, [file]);
  expect(await failure(sync.apply("lease", plan.planId, 10, reader([entry])))).toEqual(
    new Error("failed"),
  );
  expect(sync.isReady()).toBe(false);
  expect(await failure(sync.apply("lease", plan.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  fail = false;
  expect(() => sync.plan("lease", 100, [file])).toThrow(SyncReject);
  const retry = sync.plan("lease", 100, [file], []);
  await sync.apply("lease", retry.planId, 10, reader([entry]));
  expect(sync.isReady()).toBe(true);
});

// Kills: skipping removals when the upload set is empty.
test("removes entries with an empty archive", async () => {
  const { sync, calls } = fixture([file]);
  const plan = sync.plan("lease", 100, []);
  expect(await sync.apply("lease", plan.planId, 10, reader([]))).toEqual({ applied: 0, bytes: 10 });
  expect(calls[0]?.removes).toEqual(["a"]);
});

// Kills: accepting invalid manifests before diffing them.
test("rejects unsafe and duplicate manifest entries", () => {
  const { sync } = fixture();
  expect(() => sync.plan("lease", 100, [{ ...file, path: "../a" }])).toThrow(SyncReject);
  expect(() => sync.plan("lease", 100, [file, file])).toThrow(SyncReject);
});

// Kills: marking a workspace ready after snapshot publication fails.
test("keeps the workspace unready if publication fails", async () => {
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    { apply: (): Promise<void> => Promise.resolve() },
    () => Promise.reject(new Error("publication failed")),
    [],
    true,
  );
  const plan = sync.plan("lease", 100, [file]);
  expect(await failure(sync.apply("lease", plan.planId, 10, reader([entry])))).toEqual(
    new Error("publication failed"),
  );
  expect(sync.isReady()).toBe(false);
});

// Kills: permitting reuse of a plan after an invalid archive.
test("consumes a plan when archive validation fails", async () => {
  const { sync, calls } = fixture();
  const plan = sync.plan("lease", 100, [file]);
  expect(await failure(sync.apply("lease", plan.planId, 10, reader([])))).toBeInstanceOf(
    SyncReject,
  );
  expect(await failure(sync.apply("lease", plan.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  expect(calls).toHaveLength(0);
});
