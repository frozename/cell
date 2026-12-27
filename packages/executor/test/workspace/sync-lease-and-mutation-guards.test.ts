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

// Kills: omitting the lease check after manifest validation.
test("rechecks expiry after manifest validation", async () => {
  let checks = 0;
  const { sync } = fixture();
  expect(
    await sync
      .plan("lease", () => ({ state: ++checks >= 2 ? "released" : "active", expiresAt: 100 }), [
        file,
      ])
      .catch((error: unknown) => error),
  ).toBeInstanceOf(SyncLeaseInvalid);
});

// Kills: reporting a stale plan after termination while reading the archive.
test("lease termination precedes a stale plan after reading", async () => {
  let active = true;
  const { sync } = fixture();
  const query = (): LeaseState => ({ state: active ? "active" : "released", expiresAt: 100 });
  const source: ArchiveReader = {
    read: () => {
      active = false;
      return Promise.resolve({ bytes: 10, entries: [entry] });
    },
  };
  expect(
    await failure(sync.apply("lease", query, new AbortController().signal, "stale", 10, source)),
  ).toBeInstanceOf(SyncLeaseInvalid);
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
  const plan = await sync.plan("lease", query, [file]);
  const first = sync.apply("lease", query, signal, plan.planId, 10, reader([entry]));
  await pendingRemoval;
  try {
    expect(await sync.plan("lease", query, [file]).catch((error: unknown) => error)).toBeInstanceOf(
      SyncUnavailable,
    );
    expect(() => {
      sync.invalidate("lease");
    }).toThrow(SyncUnavailable);
    expect(
      await failure(sync.apply("lease", query, signal, plan.planId, 10, reader([entry]))),
    ).toHaveProperty("code", "unavailable");
  } finally {
    finish();
    await first;
  }
});
