import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type LeaseState,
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
): SyncPlanResponse {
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

// Kills: invoking caller-owned array methods or reading a field twice during canonicalization.
test("snapshots hostile arrays and changing accessors", async () => {
  const { sync, calls } = fixture();
  let reads = 0;
  const desired = [
    {
      ...file,
      get path(): string {
        return ++reads === 1 ? "a" : "../evil";
      },
    },
  ];
  Object.defineProperty(desired, "map", { value: () => [{ ...file, path: "../evil" }] });
  const plan = planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), desired);
  const uploads = [{ ...entry }];
  Object.defineProperty(uploads, "map", { value: () => [{ ...entry, path: "../evil" }] });
  await applySync(sync, "lease", plan.planId, 10, reader(uploads));
  expect(reads).toBe(1);
  expect(calls[0]?.uploads[0]?.path).toBe("a");
});

// Kills: letting an accessor exception escape canonicalization.
test("maps throwing array accessors to reject", async () => {
  const { sync } = fixture();
  const entries = [entry];
  Object.defineProperty(entries, 0, {
    get: () => {
      throw new Error("hostile");
    },
  });
  const plan = planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader(entries)))).toBeInstanceOf(
    SyncReject,
  );
});

// Kills: stripping unknown fields or synthesizing a missing required symlink mode.
test("preserves strict manifest schema fields", () => {
  const { sync } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  expect(() => planSync(sync, "lease", query, [{ ...file, link: "a" } as ManifestEntry])).toThrow(
    SyncReject,
  );
  const missing = { path: "link", type: "symlink", link: "a", size: 0, mtime: 1000 };
  expect(() => planSync(sync, "lease", query, [missing as ManifestEntry])).toThrow(SyncReject);
});

// Kills: retaining caller-owned archive data across removal.
test("copies bytes before removal mutates the source", async () => {
  const source = new Uint8Array([97]);
  let installed = 0;
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => {
        source[0] = 98;
        return Promise.resolve();
      },
      installEntries: (entries): Promise<void> => {
        installed = entries[0]?.data[0] ?? 0;
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
  );
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = planSync(sync, "lease", query, [file]);
  await applySync(sync, "lease", plan.planId, 10, reader([{ ...entry, data: source }]));
  expect(installed).toBe(97);
});

// Kills: checking plan identity before reading and enforcing expanded content limits.
test("reads unknown plans and enforces expanded size first", async () => {
  const { sync } = fixture();
  let reads = 0;
  const source: ArchiveReader = {
    read: () => {
      reads++;
      return Promise.resolve({ bytes: 10, entries: [entry] });
    },
  };
  expect(await failure(applySync(sync, "lease", "unknown", 10, source))).toBeInstanceOf(SyncReject);
  expect(reads).toBe(1);
  const plan = planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(
    await failure(
      applySync(sync, "lease", plan.planId, 10, reader([{ ...entry, size: 536870913 }])),
    ),
  ).toHaveProperty("code", "quota");
});

// Kills: changing request, archive, expanded or remaining-storage comparisons to inclusive limits.
test("accepts exact limits and rejects one over", async () => {
  const cap = 536870912;
  for (const [request, archive, size, remaining, code] of [
    [cap, cap, 1, 1, "ok"],
    [cap + 1, cap + 1, 1, 1, "quota"],
    [1, cap + 1, 1, 1, "quota"],
    [1, 1, cap, cap, "reject"],
    [1, 1, cap + 1, cap + 1, "quota"],
    [1, 1, 1, 0, "quota"],
  ] as const) {
    const sync = new WorkspaceSync(
      () => 0,
      () => "plan",
      {
        removeEntries: (): Promise<void> => Promise.resolve(),
        installEntries: (): Promise<void> => Promise.resolve(),
      },
      () => Promise.resolve({ commit: () => true }),
      [],
      true,
      () => remaining,
    );
    const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
    const plan = planSync(sync, "lease", query, [file]);
    const result = await failure(
      applySync(sync, "lease", plan.planId, request, reader([{ ...entry, size }], archive)),
    );
    if (code === "ok") expect(result).toBeUndefined();
    else expect(result).toHaveProperty("code", code);
  }
});

// Kills: checking conflicts before reading quotas or using a stale busy snapshot.
test("samples conflict after the body and enforces quota first", async () => {
  let finish = (): void => {
    throw new Error("not started");
  };
  let started = (): void => {
    throw new Error("not started");
  };
  const inRemoval = new Promise<void>((resolve) => {
    started = resolve;
  });
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> =>
        new Promise<void>((resolve) => {
          finish = resolve;
          started();
        }),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () => Promise.resolve({ commit: () => true }),
  );
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = planSync(sync, "lease", query, [file]);
  const first = applySync(sync, "lease", plan.planId, 10, reader([entry]));
  await inRemoval;
  expect(
    await failure(
      applySync(sync, "lease", plan.planId, 10, reader([{ ...entry, size: 536870913 }])),
    ),
  ).toHaveProperty("code", "quota");
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([entry])))).toHaveProperty(
    "code",
    "unavailable",
  );
  const second = applySync(sync, "lease", plan.planId, 10, {
    read: async () => {
      finish();
      await first;
      return { bytes: 10, entries: [entry] };
    },
  });
  expect(await failure(second)).toBeInstanceOf(SyncReject);
});

// Kills: copying archive bytes with the caller's typed-array species constructor.
test("copies bytes independently of typed array species and length overrides", async () => {
  let source: Uint8Array = new Uint8Array([97]);
  class Evil extends Uint8Array {}
  function species(): Uint8Array {
    return source;
  }
  Object.defineProperty(Evil, Symbol.species, { value: species });
  source = new Evil([97]);
  Object.defineProperty(source, "length", { value: 0 });
  let installed = 0;
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => {
        source[0] = 98;
        return Promise.resolve();
      },
      installEntries: (entries): Promise<void> => {
        installed = entries[0]?.data[0] ?? 0;
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
  );
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = sync.plan("lease", query, [file]);
  await sync.apply(
    "lease",
    query,
    new AbortController().signal,
    plan.planId,
    10,
    reader([{ ...entry, data: source }]),
  );
  expect(installed).toBe(97);
});

// Kills: looking up Object.hasOwn after reading an untrusted manifest accessor.
test("captures own-property checks before reading manifest accessors", () => {
  const { sync } = fixture();
  const original = Object.hasOwn;
  const link = {
    get path(): string {
      Object.hasOwn = (): boolean => true;
      return "link";
    },
    type: "symlink",
    link: "a",
    size: 0,
    mtime: 1000,
  };
  try {
    expect(() =>
      sync.plan("lease", () => ({ state: "active", expiresAt: 100 }), [link as ManifestEntry]),
    ).toThrow(SyncReject);
  } finally {
    Object.hasOwn = original;
  }
});

// Kills: omitting the archive size comparison for non-file entries.
test("rejects a directory carrying nonzero payload", async () => {
  const { sync } = fixture();
  const directory: ManifestEntry = {
    path: "a",
    type: "directory",
    size: 0,
    mtime: 1000,
    mode: 0o644,
  };
  const plan = planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [directory]);
  expect(
    await failure(
      applySync(sync, "lease", plan.planId, 10, reader([{ ...entry, type: "directory" }])),
    ),
  ).toBeInstanceOf(SyncReject);
});
