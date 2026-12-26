import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type LeaseState,
  type PrepareWorkspacePublication,
  type WorkspaceApplier,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const active = (): LeaseState => ({ state: "active", expiresAt: 100 });

function fileEntry(path: string, text: string, mtime: number): [ManifestEntry, ArchiveEntry] {
  const data = new TextEncoder().encode(text);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const seconds = String(Math.trunc(mtime / 1000)) + "." + String(mtime % 1000).padStart(3, "0");
  return [
    { path, type: "file", size: data.length, mtime, mode: 0o644, sha256 },
    { path, type: "file", size: data.length, mtime: seconds, mode: 0o644, data, sparse: false },
  ];
}

const src: ManifestEntry = { path: "src", type: "directory", size: 0, mtime: 5250, mode: 0o750 };
const nested: ManifestEntry = {
  path: "src/lib",
  type: "directory",
  size: 0,
  mtime: 6000,
  mode: 0o755,
};
const srcHeader: ArchiveEntry = {
  path: "src",
  type: "directory",
  size: 0,
  mtime: "5.250",
  mode: 0o750,
  data: new Uint8Array(),
  sparse: false,
};
const [kept] = fileEntry("src/kept", "kept", 1000);
const [old] = fileEntry("src/a", "old", 1000);
const [changed, changedEntry] = fileEntry("src/a", "new", 2000);
const [gone] = fileEntry("src/gone", "gone", 1000);
const [top, topEntry] = fileEntry("top", "top", 3000);

type Applied = { removes: readonly string[]; installs: readonly ArchiveEntry[] };

function recordingApplier(batch: boolean, applied: Applied[]): WorkspaceApplier {
  const applier: WorkspaceApplier = {
    removeEntries(removes): Promise<void> {
      applied.push({ removes, installs: [] });
      return Promise.resolve();
    },
    installEntries(installs): Promise<void> {
      const last = applied.at(-1);
      if (last !== undefined) last.installs = installs;
      return Promise.resolve();
    },
  };
  if (!batch) return applier;
  return {
    ...applier,
    async applyBatch(
      removes,
      installs,
      signal,
      prepare: PrepareWorkspacePublication,
    ): Promise<void> {
      applied.push({ removes, installs });
      const publication = await prepare(signal);
      if (publication.admit()) await publication.commit(signal);
    },
  };
}

async function applyOnce(
  initial: ManifestEntry[],
  desired: ManifestEntry[],
  archive: ArchiveEntry[],
  batch: boolean,
): Promise<{ need: readonly string[]; applied: Applied[]; count: number }> {
  const applied: Applied[] = [];
  let id = 0;
  const sync = new WorkspaceSync(
    () => 0,
    () => `plan${String(++id)}`,
    recordingApplier(batch, applied),
    () => Promise.resolve({ commit: () => true }),
    initial,
    true,
  );
  const plan = await sync.plan("lease", active, desired);
  const reader = {
    read: (): Promise<{ entries: ArchiveEntry[]; bytes: number }> =>
      Promise.resolve({ entries: archive, bytes: 10 }),
  };
  const signal = new AbortController().signal;
  const result = await sync.apply("lease", active, signal, plan.planId, 10, reader);
  return { need: plan.need, applied, count: result.applied };
}

// Kills: leaving a kept directory with the mtime an install or removal gave it on disk, so a
// retained tree drifts from its manifest and the next adopter resends the directory.
test.each([false, true])(
  "a changed file's kept directory is finished with its planned mtime (batch %p)",
  async (batch) => {
    const { need, applied, count } = await applyOnce(
      [src, kept, old, gone],
      [src, kept, changed],
      [changedEntry],
      batch,
    );
    expect(need).toEqual(["src/a"]);
    expect(count).toBe(1);
    expect(applied).toEqual([{ removes: ["src/gone"], installs: [srcHeader, changedEntry] }]);
  },
);

// Kills: adding the workspace root, a directory the archive already carries, or an ancestor
// whose own listing did not change.
test("only the direct parent of a changed name is added, once, and never the root", async () => {
  const [deep, deepEntry] = fileEntry("src/lib/x", "x", 4000);
  const [deeper, deeperEntry] = fileEntry("src/lib/y", "y", 4000);
  const [freshFile, freshFileEntry] = fileEntry("fresh/z", "z", 4000);
  const fresh: ManifestEntry = { ...nested, path: "fresh" };
  const freshEntry: ArchiveEntry = { ...srcHeader, path: "fresh", mtime: "6.000", mode: 0o755 };
  const { applied } = await applyOnce(
    [src, nested, top],
    [fresh, freshFile, src, nested, deep, deeper, top],
    [freshEntry, freshFileEntry, deepEntry, deeperEntry],
    false,
  );
  const nestedHeader = { ...srcHeader, path: "src/lib", mtime: "6.000", mode: 0o755 };
  expect(applied).toEqual([
    { removes: [], installs: [freshEntry, freshFileEntry, nestedHeader, deepEntry, deeperEntry] },
  ]);
  const rootOnly = await applyOnce([], [top], [topEntry], false);
  expect(rootOnly.applied).toEqual([{ removes: [], installs: [topEntry] }]);
});
