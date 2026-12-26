import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type LeaseState,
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
// Kills: accepting accessor properties, exotic prototypes, or byte-array subclasses.
test("rejects non-decoded values without invoking the applier", async () => {
  class Bytes extends Uint8Array {}
  const badManifest = Object.defineProperty({ ...file }, "path", { get: () => "a" });
  const custom = Object.assign(Object.create({ inherited: true }) as object, file) as ManifestEntry;
  for (const value of [badManifest, custom]) {
    const { sync, calls } = fixture();
    expect(
      await sync
        .plan("lease", () => ({ state: "active", expiresAt: 100 }), [value])
        .catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
    expect(calls).toEqual([]);
  }
  const originalFrom = Object.getOwnPropertyDescriptor(Buffer, "from");
  const poisoned = Object.defineProperty({ ...entry }, "path", {
    get: () => {
      Buffer.from = (): never => {
        throw new Error("poisoned");
      };
      return "a";
    },
  });
  try {
    for (const value of [poisoned, { ...entry, data: new Bytes([97]) }]) {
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
            reader([value]),
          ),
        ),
      ).toHaveProperty("code", "reject");
      expect(calls).toEqual([]);
    }
  } finally {
    if (originalFrom !== undefined) Object.defineProperty(Buffer, "from", originalFrom);
  }
});

// Kills: normalizing malformed symlink modes before validating their type and range.
test("rejects malformed symlink modes in manifests and archives", async () => {
  const link: ManifestEntry = {
    path: "link",
    type: "symlink",
    link: "a",
    size: 0,
    mtime: 1000,
    mode: 0,
  };
  for (const mode of ["bad", undefined, -1, 0.5, NaN, 0o1000, 0o4777]) {
    const { sync, calls } = fixture();
    const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
    expect(
      await sync
        .plan("lease", query, [{ ...link, mode } as ManifestEntry])
        .catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
    if (typeof mode === "number" && mode > 0o777) continue;
    const plan = await sync.plan("lease", query, [link]);
    const upload = {
      ...entry,
      path: "link",
      type: "symlink",
      link: "a",
      size: 0,
      data: new Uint8Array(),
      mode,
    } as ArchiveEntry;
    expect(
      await failure(
        sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([upload])),
      ),
    ).toHaveProperty("code", "reject");
    expect(calls).toEqual([]);
  }
});

// Kills: accepting symlink data with a nonzero payload.
test("rejects nonzero symlink payload", async () => {
  const { sync, calls } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const link: ManifestEntry = {
    path: "link",
    type: "symlink",
    link: "a",
    size: 0,
    mtime: 1000,
    mode: 0,
  };
  const plan = await sync.plan("lease", query, [link]);
  expect(
    await failure(
      sync.apply(
        "lease",
        query,
        new AbortController().signal,
        plan.planId,
        10,
        reader([{ ...entry, path: "link", type: "symlink", link: "a", size: 0 }]),
      ),
    ),
  ).toHaveProperty("code", "reject");
  expect(calls).toEqual([]);
});

// Kills: accepting directory data whose length differs from its declared size.
test("rejects a directory payload with zero declared size", async () => {
  const { sync, calls } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const directory: ManifestEntry = {
    path: "dir",
    type: "directory",
    size: 0,
    mtime: 1000,
    mode: 0o644,
  };
  const plan = await sync.plan("lease", query, [directory]);
  const upload: ArchiveEntry = { ...entry, path: "dir", type: "directory", size: 0 };
  expect(
    await failure(
      sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([upload])),
    ),
  ).toHaveProperty("code", "reject");
  expect(calls).toEqual([]);
});

// Kills: returning a validation rejection after the lease expires during validation.
test("lease termination takes precedence over an invalid manifest", async () => {
  let checks = 0;
  const { sync } = fixture();
  const query = (): LeaseState => ({
    state: ++checks === 1 ? "active" : "released",
    expiresAt: 100,
  });
  expect(
    await sync.plan("lease", query, [{ ...file, size: -1 }]).catch((error: unknown) => error),
  ).toBeInstanceOf(SyncLeaseInvalid);
});

// Kills: staging publication without checking the lease after installation.
test("does not stage publication when installation releases the lease", async () => {
  let active = true;
  let staged = false;
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => {
        active = false;
        return Promise.resolve();
      },
    },
    (): Promise<{ commit(): boolean }> => {
      staged = true;
      return Promise.resolve({ commit: () => true });
    },
  );
  const query = (): LeaseState => ({ state: active ? "active" : "released", expiresAt: 100 });
  const plan = await sync.plan("lease", query, [file]);
  expect(
    await failure(
      sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([entry])),
    ),
  ).toBeInstanceOf(SyncLeaseInvalid);
  expect(staged).toBe(false);
});

// Kills: publishing an empty manifest or omitting the successful snapshot update.
test("publishes and retains the full manifest", async () => {
  let published: readonly ManifestEntry[] = [];
  let id = 0;
  const sync = new WorkspaceSync(
    () => 0,
    () => String(++id),
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    (manifest): Promise<{ commit(): boolean }> => {
      published = manifest;
      return Promise.resolve({ commit: () => true });
    },
  );
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = await sync.plan("lease", query, [file]);
  await sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([entry]));
  expect(published).toEqual([file]);
  expect((await sync.plan("lease", query, [file])).need).toEqual([]);
});

// Kills: omitting the lease check after plan calculation.
test("checks lease after calculating a plan", async () => {
  let now = 0;
  const sync = new WorkspaceSync(
    () => now,
    () => {
      now = 100;
      return "plan";
    },
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    (): Promise<{ commit(): boolean }> => Promise.resolve({ commit: () => true }),
  );
  expect(
    await sync
      .plan("lease", () => ({ state: "active", expiresAt: 100 }), [file])
      .catch((error: unknown) => error),
  ).toBeInstanceOf(SyncLeaseInvalid);
});

// Kills: omitting the lease check after archive validation or after removal.
test("checks lease at each mutation boundary", async () => {
  for (const expiredCheck of [5, 6]) {
    let checks = 0;
    let removes = 0;
    let installs = 0;
    const sync = new WorkspaceSync(
      () => 0,
      () => "plan",
      {
        removeEntries: (): Promise<void> => {
          removes++;
          return Promise.resolve();
        },
        installEntries: (): Promise<void> => {
          installs++;
          return Promise.resolve();
        },
      },
      (): Promise<{ commit(): boolean }> => Promise.resolve({ commit: () => true }),
    );
    const plan = await sync.plan("lease", () => ({ state: "active", expiresAt: 100 }), [file]);
    const query = (): LeaseState => ({
      state: ++checks >= expiredCheck ? "released" : "active",
      expiresAt: 100,
    });
    expect(
      await failure(
        sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([entry])),
      ),
    ).toBeInstanceOf(SyncLeaseInvalid);
    expect(removes).toBe(expiredCheck === 5 ? 0 : 1);
    expect(installs).toBe(0);
  }
});

// Kills: retaining consumed or expired plan identifiers indefinitely.
test("releases consumed and expired plan identifiers", async () => {
  let now = 0;
  let id = 0;
  const sync = new WorkspaceSync(
    () => now,
    () => `plan${String(++id)}`,
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    (): Promise<{ commit(): boolean }> => Promise.resolve({ commit: () => true }),
  );
  const ids: unknown = Reflect.get(sync, "ids");
  expect(ids).toBeInstanceOf(Map);
  if (!(ids instanceof Map)) throw new Error("Missing plan identifiers");
  const query = (): LeaseState => ({ state: "active", expiresAt: now + 100 });
  const first = await sync.plan("lease", query, [file]);
  await sync.apply("lease", query, new AbortController().signal, first.planId, 10, reader([entry]));
  expect(ids.has(first.planId)).toBe(false);
  const second = await sync.plan("lease", query, [file]);
  now = 101;
  await sync.plan("lease", query, [file]);
  expect(ids.has(second.planId)).toBe(false);
});
