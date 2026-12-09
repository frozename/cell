import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type LeaseState,
  SyncLeaseInvalid,
  SyncUnavailable,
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

// Kills: creating a plan after the lease expires during manifest canonicalization.
test("rechecks expiry after manifest validation", () => {
  const { sync, advance } = fixture();
  const desired = Array.from({ length: 30000 }, (_, index) => ({
    ...file,
    get path(): string {
      if (index === 29999) advance(100);
      return `file${String(index)}`;
    },
  }));
  expect(() => sync.plan("lease", () => ({ state: "active", expiresAt: 100 }), desired)).toThrow(
    SyncLeaseInvalid,
  );
});

// Kills: reporting a stale plan or conflict after lease termination during archive canonicalization.
test("lease termination precedes stale plan and conflict after canonicalization", async () => {
  for (const conflict of [false, true]) {
    let active = true;
    let finish = (): void => undefined;
    let started = (): void => undefined;
    const pendingRemoval = new Promise<void>((resolve) => {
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
    const query = (): LeaseState => ({ state: active ? "active" : "released", expiresAt: 100 });
    const plan = sync.plan("lease", query, [file]);
    const signal = new AbortController().signal;
    const first = conflict
      ? sync.apply("lease", query, signal, plan.planId, 10, reader([entry]))
      : undefined;
    if (conflict) await pendingRemoval;
    const upload = {
      ...entry,
      get path(): string {
        active = false;
        return "a";
      },
    };
    expect(
      await failure(
        sync.apply("lease", query, signal, conflict ? plan.planId : "stale", 10, reader([upload])),
      ),
    ).toBeInstanceOf(SyncLeaseInvalid);
    if (first !== undefined) {
      finish();
      await failure(first);
    }
  }
});

// Kills: removing any of the plan, invalidate, or apply busy guards during a live mutation.
test("refuses all conflicting operations while mutation is live", async () => {
  let finish = (): void => undefined;
  let started = (): void => undefined;
  const pendingRemoval = new Promise<void>((resolve) => {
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
  const signal = new AbortController().signal;
  const plan = sync.plan("lease", query, [file]);
  const first = sync.apply("lease", query, signal, plan.planId, 10, reader([entry]));
  await pendingRemoval;
  try {
    expect(() => sync.plan("lease", query, [file])).toThrow(SyncUnavailable);
    expect(() => {
      sync.invalidate();
    }).toThrow(SyncUnavailable);
    expect(
      await failure(sync.apply("lease", query, signal, plan.planId, 10, reader([entry]))),
    ).toHaveProperty("code", "unavailable");
  } finally {
    finish();
    await first;
  }
});
