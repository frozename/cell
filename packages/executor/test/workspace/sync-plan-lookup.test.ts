import type { ManifestEntry } from "@cell/contract";

import { type ArchiveReader, type LeaseState, WorkspaceSync } from "@cell/executor";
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
const active = (): LeaseState => ({ state: "active", expiresAt: 100 });

function create(): WorkspaceSync {
  let id = 0;
  return new WorkspaceSync(
    () => 0,
    () => `plan${String(++id)}`,
    {
      removeEntries: () => Promise.resolve(),
      installEntries: () => Promise.resolve(),
    },
    () => Promise.resolve({ commit: () => true }),
    [],
    true,
  );
}

// Kills: reporting a plan that was never issued, was issued to another lease, or has been replaced as available.
test("hasPlan matches only the current plan issued to the same lease", async () => {
  const sync = create();
  expect(sync.hasPlan("lease", "plan1")).toBe(false);
  const first = await sync.plan("lease", active, [file]);
  expect(sync.hasPlan("lease", first.planId)).toBe(true);
  expect(sync.hasPlan("other", first.planId)).toBe(false);
  expect(sync.hasPlan("lease", "plan-unknown")).toBe(false);
  const second = await sync.plan("lease", active, [file]);
  expect(sync.hasPlan("lease", second.planId)).toBe(true);
  expect(sync.hasPlan("lease", first.planId)).toBe(false);
});

// Kills: keeping a plan visible after apply consumed it or after the workspace generation moved on.
test("hasPlan is false once the plan is consumed or the workspace is invalidated", async () => {
  const sync = create();
  const source: ArchiveReader = {
    read: () => Promise.resolve({ entries: [], bytes: 0 }),
  };
  const consumed = await sync.plan("lease", active, []);
  await sync.apply("lease", active, new AbortController().signal, consumed.planId, 0, source);
  expect(sync.hasPlan("lease", consumed.planId)).toBe(false);
  const stale = await sync.plan("lease", active, []);
  sync.invalidate("lease");
  expect(sync.hasPlan("lease", stale.planId)).toBe(false);
});
