import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type LeaseState,
  SyncLeaseInvalid,
  SyncReject,
  type WorkspacePublisher,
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
      removeEntries(removes): Promise<void> {
        calls.push({ uploads: [], removes });
        return Promise.resolve();
      },
      installEntries(uploads): Promise<void> {
        const call = calls[calls.length - 1];
        if (call !== undefined) call.uploads = uploads;
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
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

const leaseQueries = new WeakMap<WorkspaceSync, Map<string, () => LeaseState>>();
function planSync(
  sync: WorkspaceSync,
  lease: string,
  query: () => LeaseState,
  desired: ManifestEntry[],
  inspected?: ManifestEntry[],
): Promise<SyncPlanResponse> {
  let queries = leaseQueries.get(sync);
  if (queries === undefined) {
    queries = new Map();
    leaseQueries.set(sync, queries);
  }
  queries.set(lease, query);
  return sync.plan(lease, query, desired, inspected);
}
function applySync(
  sync: WorkspaceSync,
  lease: string,
  planId: string,
  bytes: number,
  source: ArchiveReader,
  signal = new AbortController().signal,
): Promise<{ applied: number; bytes: number }> {
  const query =
    leaseQueries.get(sync)?.get(lease) ?? ((): LeaseState => ({ state: "active", expiresAt: 100 }));
  return sync.apply(lease, query, signal, planId, bytes, source);
}

// Kills: omitting a new file from the plan.
test("plans a new file", async () => {
  const { sync } = fixture();
  expect(
    (await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file])).need,
  ).toEqual(["a"]);
});

// Kills: failing to forward removals or publish readiness after successful mutation.
test("applies validated uploads and all removals", async () => {
  const { sync, calls } = fixture([{ ...file, path: "old" }]);
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await applySync(sync, "lease", plan.planId, 10, reader([entry]))).toEqual({
    applied: 1,
    bytes: 10,
  });
  expect(calls).toEqual([{ uploads: [entry], removes: ["old"] }]);
  expect(sync.isReady()).toBe(true);
});

// Kills: allowing an old, wrong-lease, expired or already consumed plan.
test("binds plans to the latest lease and expiry and consumes them", async () => {
  const { sync, calls, advance } = fixture();
  const old = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  const next = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await failure(applySync(sync, "lease", old.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  expect(await failure(applySync(sync, "other", next.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  await applySync(sync, "lease", next.planId, 10, reader([entry]));
  expect(await failure(applySync(sync, "lease", next.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  const expired = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
    file,
  ]);
  advance(100);
  expect(await failure(applySync(sync, "lease", expired.planId, 10, reader([])))).toBeInstanceOf(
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
    const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
    expect(
      await failure(applySync(sync, "lease", plan.planId, 10, reader(entries))),
    ).toBeInstanceOf(SyncReject);
  }
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await failure(applySync(sync, "lease", plan.planId, 11, reader([entry])))).toBeInstanceOf(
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
      removeEntries(): Promise<void> {
        return fail ? Promise.reject(new Error("failed")) : Promise.resolve();
      },
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () => Promise.resolve({ commit: () => true }),
    [{ ...file, path: "old" }],
    true,
  );
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([entry])))).toEqual(
    new Error("failed"),
  );
  expect(sync.isReady()).toBe(false);
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  fail = false;
  expect(
    await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]).catch(
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(SyncReject);
  const retry = await planSync(
    sync,
    "lease",
    () => ({ state: "active", expiresAt: 100 }),
    [file],
    [{ ...file, path: "fresh" }],
  );
  expect(retry.remove).toEqual(["fresh"]);
  await applySync(sync, "lease", retry.planId, 10, reader([entry]));
  expect(sync.isReady()).toBe(true);
});

// Kills: skipping removals when the upload set is empty.
test("removes entries with an empty archive", async () => {
  const { sync, calls } = fixture([file]);
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), []);
  expect(await applySync(sync, "lease", plan.planId, 10, reader([]))).toEqual({
    applied: 0,
    bytes: 10,
  });
  expect(calls[0]?.removes).toEqual(["a"]);
});

// Kills: accepting invalid manifests before diffing them.
test("rejects unsafe and duplicate manifest entries", async () => {
  const { sync } = fixture();
  expect(
    await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
      { ...file, path: "../a" },
    ]).catch((error: unknown) => error),
  ).toBeInstanceOf(SyncReject);
  expect(
    await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file, file]).catch(
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(SyncReject);
});

// Kills: marking a workspace ready after snapshot publication fails.
test("keeps the workspace unready if publication fails", async () => {
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () => Promise.reject(new Error("publication failed")),
    [],
    true,
  );
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([entry])))).toEqual(
    new Error("publication failed"),
  );
  expect(sync.isReady()).toBe(false);
});

// Kills: permitting reuse of a plan after an invalid archive.
test("consumes a plan when archive validation fails", async () => {
  const { sync, calls } = fixture();
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([])))).toBeInstanceOf(
    SyncReject,
  );
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncReject,
  );
  expect(calls).toHaveLength(0);
});

// Kills: rejecting a planned symlink or comparing its ignored mode.
test("applies a symlink with its exact target", async () => {
  const { sync } = fixture();
  const link: ManifestEntry = {
    path: "link",
    type: "symlink",
    link: "a",
    size: 0,
    mtime: 1000,
    mode: 0o777,
  };
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
    file,
    link,
  ]);
  const archiveLink = {
    ...entry,
    path: "link",
    type: "symlink",
    link: "a",
    size: 0,
    data: new Uint8Array(),
    mode: 0,
  };
  expect(await applySync(sync, "lease", plan.planId, 10, reader([entry, archiveLink]))).toEqual({
    applied: 2,
    bytes: 10,
  });
});

// Kills: accepting a symlink whose target differs from the plan.
test("rejects a different symlink target", async () => {
  const { sync, calls } = fixture();
  const link: ManifestEntry = {
    path: "link",
    type: "symlink",
    link: "a",
    size: 0,
    mtime: 1000,
    mode: 0o777,
  };
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [link]);
  const upload = {
    ...entry,
    path: "link",
    type: "symlink",
    link: "other",
    size: 0,
    data: new Uint8Array(),
  };
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([upload])))).toBeInstanceOf(
    SyncReject,
  );
  expect(calls).toHaveLength(0);
});

// Kills: accepting a stale generation after another workspace mutation.
test("invalidates old plans and uses the inspected workspace", async () => {
  const { sync } = fixture([file]);
  const lease = (): { state: "active"; expiresAt: number } => ({ state: "active", expiresAt: 100 });
  const old = await planSync(sync, "lease", lease, [file]);
  sync.invalidate("lease");
  expect(await failure(applySync(sync, "lease", old.planId, 10, reader([])))).toBeInstanceOf(
    SyncReject,
  );
  const fresh = [{ ...file, path: "fresh" }];
  const next = await planSync(sync, "lease", lease, [file], fresh);
  expect(next.need).toEqual(["a"]);
  expect(next.remove).toEqual(["fresh"]);
  expect((await planSync(sync, "lease", lease, [file], [file])).need).toEqual([]);
});

// Kills: ignoring inspected denied files, skipping removal-only apply, or setting readiness before publication.
test("a stale denied regular file is removed before the workspace can become ready", async () => {
  let nextId = 0;
  let publish = false;
  const removed: string[][] = [];
  const sync = new WorkspaceSync(
    () => 0,
    () => `plan-${String(++nextId)}`,
    {
      removeEntries: (paths): Promise<void> => {
        removed.push([...paths]);
        return Promise.resolve();
      },
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    (): ReturnType<WorkspacePublisher> => {
      expect(sync.isReady()).toBe(false);
      return Promise.resolve({ commit: () => publish });
    },
  );
  const lease = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const stale = { ...file, path: ".env" };
  const plan = await planSync(sync, "lease", lease, [], [stale]);
  expect(plan).toMatchObject({ need: [], remove: [".env"] });
  expect(sync.isReady()).toBe(false);
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([])))).toBeInstanceOf(
    SyncReject,
  );
  expect(sync.isReady()).toBe(false);
  expect(removed).toEqual([[".env"]]);
  publish = true;
  const retry = await planSync(sync, "lease", lease, [], []);
  expect(retry.remove).toEqual([]);
  expect(await applySync(sync, "lease", retry.planId, 10, reader([]))).toEqual({
    applied: 0,
    bytes: 10,
  });
  expect(sync.isReady()).toBe(true);
});

// Kills: retaining the original expiry instead of querying the renewed lease.
test("honors renewal after planning", async () => {
  const { sync, advance } = fixture();
  let expiresAt = 100;
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt }), [file]);
  expiresAt = 200;
  advance(100);
  expect(await applySync(sync, "lease", plan.planId, 10, reader([entry]))).toEqual({
    applied: 1,
    bytes: 10,
  });
});

// Kills: completing or publishing after lease termination while reading or applying.
test("stops when the lease terminates during reading or applying", async () => {
  for (const stage of ["read", "apply"]) {
    let active = true;
    let published = false;
    const sync = new WorkspaceSync(
      () => 0,
      () => "plan",
      {
        removeEntries: (): Promise<void> => {
          if (stage === "apply") active = false;
          return Promise.resolve();
        },
        installEntries: (): Promise<void> => Promise.resolve(),
      },
      () => {
        return Promise.resolve({
          commit: () => {
            published = true;
            return true;
          },
        });
      },
      [],
      true,
    );
    const plan = await planSync(
      sync,
      "lease",
      () => ({ state: active ? "active" : "released", expiresAt: 100 }),
      [file],
    );
    const source: ArchiveReader = {
      read: () => {
        if (stage === "read") active = false;
        return Promise.resolve({ bytes: 10, entries: [entry] });
      },
    };
    expect(await failure(applySync(sync, "lease", plan.planId, 10, source))).toBeInstanceOf(
      SyncLeaseInvalid,
    );
    expect(sync.isReady()).toBe(false);
    expect(published).toBe(false);
  }
});

// Kills: publishing readiness after termination while publishing.
test("stays unready when the lease terminates during publication", async () => {
  let active = true;
  let published = false;
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () => {
      active = false;
      return Promise.resolve({
        commit: () => {
          published = true;
          return true;
        },
      });
    },
    [],
    true,
  );
  const plan = await planSync(
    sync,
    "lease",
    () => ({ state: active ? "active" : "released", expiresAt: 100 }),
    [file],
  );
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncLeaseInvalid,
  );
  expect(sync.isReady()).toBe(false);
  expect(published).toBe(false);
});

// Kills: accepting non-finite live lease expiration.
test("rejects a malformed live lease", async () => {
  const { sync } = fixture();
  expect(
    await planSync(sync, "lease", () => ({ state: "active", expiresAt: NaN }), [file]).catch(
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(SyncReject);
});

// Kills: omitting any contract credential-pattern family from the node-side content scan.
test("rejects content matching each contract credential-policy family", async () => {
  const applyContent = async (content: string): Promise<{ applied: number; bytes: number }> => {
    const payload = new TextEncoder().encode(content);
    const manifest: ManifestEntry = {
      ...file,
      size: payload.length,
      sha256: createHash("sha256").update(payload).digest("hex"),
    };
    const { sync } = fixture();
    const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
      manifest,
    ]);
    return await applySync(
      sync,
      "lease",
      plan.planId,
      10,
      reader([{ ...entry, size: payload.length, data: payload }]),
    );
  };
  const token = "a".repeat(20);
  const rejected: readonly string[] = [
    "ll_agt_" + token,
    "ghp_" + token,
    "gho_" + token,
    "ghs_" + token,
    "ghu_" + token,
    "ghr_" + token,
    "github_pat_" + token,
    "sk-" + token,
    "-----BEGIN PGP PRIVATE" + " KEY BLOCK-----",
    "-----BEGIN RSA PRIVATE" + " KEY-----",
    "-----BEGIN PRIVATE" + " KEY-----",
    "AGE-SECRET-" + "KEY-" + "A".repeat(20),
    "AKIA" + "A".repeat(16),
    "ASIA" + "A".repeat(16),
  ];
  for (const content of rejected) {
    expect(await failure(applyContent(content))).toBeInstanceOf(SyncReject);
  }
  expect(await applyContent("task-AGE-SECRET-" + "KEY-ABC")).toEqual({ applied: 1, bytes: 10 });
});

// Kills: rejecting valid directory entries.
test("applies a directory", async () => {
  const { sync } = fixture();
  const directory: ManifestEntry = {
    path: "dir",
    type: "directory",
    size: 0,
    mtime: 1000,
    mode: 0o755,
  };
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
    directory,
  ]);
  expect(
    await applySync(
      sync,
      "lease",
      plan.planId,
      10,
      reader([
        { ...entry, path: "dir", type: "directory", size: 0, mode: 0o755, data: new Uint8Array() },
      ]),
    ),
  ).toEqual({ applied: 1, bytes: 10 });
});

// Kills: trusting malformed archive objects or archive entry fields.
test("rejects malformed injected archives", async () => {
  const malformed: unknown[] = [
    null,
    {},
    { bytes: 10, entries: null },
    { bytes: 10, entries: [null] },
    { bytes: 10, entries: [{ ...entry, data: undefined }] },
    { bytes: 10, entries: [{ ...entry, sparse: 0 }] },
    { bytes: 10, entries: [{ ...entry, mtime: null }] },
    { bytes: 10, entries: [{ ...entry, mode: NaN }] },
  ];
  for (const value of malformed) {
    const { sync } = fixture();
    const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
    const source: ArchiveReader = {
      read: () => Promise.resolve(value as Awaited<ReturnType<ArchiveReader["read"]>>),
    };
    expect(await failure(applySync(sync, "lease", plan.planId, 10, source))).toBeInstanceOf(
      SyncReject,
    );
  }
});

// Kills: skipping the lease expiry check after reading the archive.
test("rejects expiry during the archive read", async () => {
  const { sync, advance, calls } = fixture();
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  const source: ArchiveReader = {
    read: () => {
      advance(100);
      return Promise.resolve({ bytes: 10, entries: [] });
    },
  };
  expect(await failure(applySync(sync, "lease", plan.planId, 10, source))).toBeInstanceOf(
    SyncLeaseInvalid,
  );
  expect(calls).toHaveLength(0);
  expect(sync.isReady()).toBe(false);
});

// Kills: ignoring cancellation after the archive read.
test("stops an aborted operation", async () => {
  const { sync, calls } = fixture();
  const controller = new AbortController();
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  const source: ArchiveReader = {
    read: () => {
      controller.abort();
      return Promise.resolve({ bytes: 10, entries: [entry] });
    },
  };
  expect(
    await failure(applySync(sync, "lease", plan.planId, 10, source, controller.signal)),
  ).toBeInstanceOf(SyncLeaseInvalid);
  expect(calls).toHaveLength(0);
  expect(sync.isReady()).toBe(false);
});

// Kills: failing to commit the prepared snapshot after the final lease check.
test("commits a prepared snapshot on success", async () => {
  let published = false;
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () =>
      Promise.resolve({
        commit: () => {
          published = true;
          return true;
        },
      }),
    [],
    true,
  );
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  await applySync(sync, "lease", plan.planId, 10, reader([entry]));
  expect(published).toBe(true);
});

// Kills: omitting the lease check immediately before the staged manifest commit.
test("an inactive lease cannot commit after admission", async () => {
  let active = true;
  let committed = false;
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
      applyBatch: async (_remove, _entries, signal, prepare): Promise<void> => {
        const transaction = await prepare(signal);
        expect(transaction.admit()).toBe(true);
        active = false;
        await transaction.commit(signal);
      },
    },
    () =>
      Promise.resolve({
        commit: () => {
          committed = true;
          return true;
        },
      }),
    [],
    true,
  );
  const plan = await planSync(
    sync,
    "lease",
    () => ({ state: active ? "active" : "released", expiresAt: 100 }),
    [file],
  );
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([entry])))).toBeInstanceOf(
    SyncLeaseInvalid,
  );
  expect(committed).toBe(false);
  expect(sync.isReady()).toBe(false);
});
