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

// Kills: invoking accessors or caller-owned array methods during canonicalization.
test("rejects hostile arrays and accessors", async () => {
  const { sync, calls } = fixture();
  let reads = 0;
  const desired = [
    {
      ...file,
      get path(): string {
        reads++;
        return "a";
      },
    },
  ];
  expect(
    await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), desired).catch(
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(SyncReject);
  expect(reads).toBe(0);
  expect(calls).toEqual([]);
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
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader(entries)))).toBeInstanceOf(
    SyncReject,
  );
});

// Kills: stripping unknown fields or synthesizing a missing required symlink mode.
test("preserves strict manifest schema fields", async () => {
  const { sync } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  expect(
    await planSync(sync, "lease", query, [{ ...file, link: "a" } as ManifestEntry]).catch(
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(SyncReject);
  const missing = { path: "link", type: "symlink", link: "a", size: 0, mtime: 1000 };
  expect(
    await planSync(sync, "lease", query, [missing as ManifestEntry]).catch(
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(SyncReject);
});

// Kills: retaining caller-owned archive data across removal.
test("a public caller mutating submitted bytes cannot change what is installed", async () => {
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
  const plan = await planSync(sync, "lease", query, [file]);
  await applySync(sync, "lease", plan.planId, 10, reader([{ ...entry, data: source }]));
  expect(installed).toBe(97);
});

// Kills: enumerating typed-array indices during the byte copy.
test("copies multi-MiB byte arrays without enumerating their keys", async () => {
  const source = new Uint8Array(8 * 1024 * 1024);
  source[0] = 97;
  source[source.length - 1] = 98;
  const size = source.length;
  const sha256 = createHash("sha256").update(source).digest("hex");
  const { sync, calls } = fixture();
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
    { ...file, size, sha256 },
  ]);
  const started = performance.now();
  expect(
    await applySync(
      sync,
      "lease",
      plan.planId,
      size,
      reader([{ ...entry, size, data: source }], size),
    ),
  ).toEqual({ applied: 1, bytes: size });
  expect(performance.now() - started).toBeLessThan(750);
  const installed = calls[0]?.uploads[0]?.data;
  expect(installed).not.toBe(source);
  expect(installed?.length).toBe(size);
  expect([installed?.[0], installed?.[size - 1]]).toEqual([97, 98]);
}, 10000);

// Kills: reading a caller-defined length property instead of the captured typed-array getter.
test("copies only indexed byte data without invoking expandos", async () => {
  const source = Uint8Array.of(97);
  let reads = 0;
  Object.defineProperty(source, "length", {
    get: () => {
      reads += 1;
      return 0;
    },
  });
  const { sync, calls } = fixture();
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(
    await applySync(sync, "lease", plan.planId, 10, reader([{ ...entry, data: source }])),
  ).toEqual({
    applied: 1,
    bytes: 10,
  });
  expect(reads).toBe(0);
  expect(calls[0]?.uploads[0]?.data).toEqual(Uint8Array.of(97));
});

// Kills: comparing need and archive paths as sets, accepting a child before its parent.
test("rejects archive entries out of plan order before mutation", async () => {
  const { sync, calls } = fixture();
  const dir: ManifestEntry = { path: "dir", type: "directory", size: 0, mtime: 1000, mode: 0o755 };
  const child = { ...file, path: "dir/a" };
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
    child,
    dir,
  ]);
  expect(plan.need).toEqual(["dir", "dir/a"]);
  const parent: ArchiveEntry = { ...dir, mtime: "1", data: new Uint8Array(), sparse: false };
  expect(
    await failure(
      applySync(sync, "lease", plan.planId, 10, reader([{ ...entry, path: child.path }, parent])),
    ),
  ).toBeInstanceOf(SyncReject);
  expect(calls).toEqual([]);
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
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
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
    const plan = await planSync(sync, "lease", query, [file]);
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
  const plan = await planSync(sync, "lease", query, [file]);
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

// Kills: accepting typed-array subclasses with a caller-controlled species.
test("rejects typed array subclasses", async () => {
  class Evil extends Uint8Array {}
  const { sync, calls } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = await sync.plan("lease", query, [file]);
  expect(
    await failure(
      sync.apply(
        "lease",
        query,
        new AbortController().signal,
        plan.planId,
        10,
        reader([{ ...entry, data: new Evil([97]) }]),
      ),
    ),
  ).toBeInstanceOf(SyncReject);
  expect(calls).toEqual([]);
});

// Kills: looking up Object.hasOwn after reading an untrusted manifest accessor.
test("captures own-property checks before reading manifest accessors", async () => {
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
    expect(
      await sync
        .plan("lease", () => ({ state: "active", expiresAt: 100 }), [link as ManifestEntry])
        .catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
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
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
    directory,
  ]);
  expect(
    await failure(
      applySync(sync, "lease", plan.planId, 10, reader([{ ...entry, type: "directory" }])),
    ),
  ).toBeInstanceOf(SyncReject);
});
