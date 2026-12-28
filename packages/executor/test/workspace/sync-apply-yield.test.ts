import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveReader,
  type ContentPin,
  type LeaseState,
  parseManifest,
  WorkPacer,
  type WorkspaceContentStore,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { largestStep, turnsDuring } from "./turns.js";

const largest = 100_000;
const encoder = new TextEncoder();
const lease = "lease";
const active = (): LeaseState => ({ state: "active", expiresAt: 10_000 });
const empty: ArchiveReader = { read: () => Promise.resolve({ entries: [], bytes: 1024 }) };

/** Directories and files of distinct contents, with the contents by digest. */
function tree(count = largest): { manifest: ManifestEntry[]; blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  const manifest = Array.from({ length: count }, (_, index): ManifestEntry => {
    const directory = `d${String(index - (index % 4))}`;
    if (index % 4 === 0)
      return { path: directory, type: "directory", size: 0, mtime: 1, mode: 0o755 };
    const data = encoder.encode(String(index));
    const sha256 = createHash("sha256").update(data).digest("hex");
    blobs.set(sha256, data);
    const path = `${directory}/f${String(index)}`;
    return { path, type: "file", size: data.length, mtime: 1, mode: 0o644, sha256 };
  });
  return { manifest, blobs };
}

interface Fixture {
  readonly sync: WorkspaceSync;
  /** Every manifest handed to the publisher. */
  readonly published: (readonly ManifestEntry[])[];
  /** The number of blobs in each retained set. */
  readonly retained: number[];
  readonly installed: number[];
}

function fixture(
  blobs?: ReadonlyMap<string, Uint8Array>,
  initial: readonly ManifestEntry[] = [],
): Fixture {
  const published: (readonly ManifestEntry[])[] = [];
  const retained: number[] = [];
  const installed: number[] = [];
  const content: WorkspaceContentStore | undefined =
    blobs === undefined
      ? undefined
      : {
          pin: (wanted): ContentPin => ({
            held: new Set(
              wanted.filter(({ sha256 }) => blobs.has(sha256)).map(({ sha256 }) => sha256),
            ),
            read: (sha256) => Promise.resolve(blobs.get(sha256) ?? new Uint8Array()),
            release: (): void => undefined,
          }),
          ingest: () => Promise.resolve({ release: () => Promise.resolve() }),
          retain(kept): Promise<void> {
            retained.push(kept.length);
            return Promise.resolve();
          },
          busy: () => (): void => undefined,
        };
  let id = 0;
  const sync = WorkspaceSync.restore(
    { manifest: initial, ready: true },
    {
      now: () => 0,
      nextId: () => `plan${String(++id)}`,
      applier: {
        removeEntries: () => Promise.resolve(),
        installEntries(entries): Promise<void> {
          installed.push(entries.length);
          return Promise.resolve();
        },
      },
      publish(manifest): Promise<{ commit(): boolean }> {
        published.push(manifest);
        return Promise.resolve({ commit: () => true });
      },
      ...(content === undefined ? {} : { content }),
    },
  );
  return { sync, published, retained, installed };
}

// Kills: any step of an apply over the largest manifest that runs without a yield: looking up the
// planned entries, checking or ordering the supplied ones, or collecting the blobs to retain.
test(
  "an apply of the largest manifest yields at a bounded interval",
  async () => {
    const { manifest, blobs } = tree();
    // The archive is empty, so the directories are there already and the store has every file.
    const f = fixture(
      blobs,
      manifest.filter(({ type }) => type === "directory"),
    );
    const files = largest - largest / 4;
    const apply = async (planId: string): Promise<unknown> =>
      await f.sync.apply(lease, active, new AbortController().signal, planId, 1024, empty);
    const { planId, need } = await f.sync.plan(lease, active, manifest);
    expect(need).toEqual([]);
    expect(await largestStep(() => apply(planId))).toBeLessThan(largest / 2);
    expect(f.installed).toEqual([largest]);
    expect(f.retained).toEqual([files]);
    // Nothing changes, and the whole manifest is published again.
    const again = await f.sync.plan(lease, active, manifest);
    const { turns } = await turnsDuring(() => apply(again.planId));
    expect(turns).toBeGreaterThan(64);
    expect(f.retained).toEqual([files, files]);
  },
  { timeout: 60_000 },
);

// Kills: copying the plan's manifest for the publisher, so it is no longer the one the request
// validated and is validated a second time.
test("the publisher is handed the manifest the request validated", async () => {
  const { manifest } = tree(8);
  const f = fixture();
  const validated = await parseManifest(
    manifest.filter(({ type }) => type === "directory"),
    new WorkPacer(() => undefined),
  );
  if (validated === undefined) throw new Error("invalid manifest");
  const { planId, need } = await f.sync.plan(lease, active, validated);
  const entries = need.map((path) => ({
    path,
    type: "directory",
    size: 0,
    mtime: "0.001",
    mode: 0o755,
    data: new Uint8Array(),
    sparse: false,
  }));
  const reader: ArchiveReader = { read: () => Promise.resolve({ entries, bytes: 1024 }) };
  await f.sync.apply(lease, active, new AbortController().signal, planId, 1024, reader);
  expect(f.published).toHaveLength(1);
  expect(f.published[0]).toBe(validated);
});
