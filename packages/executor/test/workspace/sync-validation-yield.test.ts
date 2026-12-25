import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type LeaseState,
  SyncLeaseInvalid,
  SyncReject,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const MIB = 1024 * 1024;

/** Names in the byte order the plan asks for them in. */
const path = (index: number): string => `f${String(index).padStart(4, "0")}`;

interface Fixture {
  readonly state: LeaseState;
  readonly installs: string[][];
  readonly apply: () => Promise<unknown>;
  readonly sync: WorkspaceSync;
}

function fixture(contents: readonly Uint8Array[], planned = contents): Fixture {
  const installs: string[][] = [];
  const state: LeaseState = { state: "active", expiresAt: 100 };
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (entries): Promise<void> => {
        installs.push(entries.map((entry) => entry.path));
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
    [],
    true,
  );
  const manifest = planned.map((data, index): ManifestEntry => ({
    path: path(index),
    type: "file",
    size: data.length,
    mtime: 0,
    mode: 0o644,
    sha256: createHash("sha256").update(data).digest("hex"),
  }));
  const entries = contents.map((data, index): ArchiveEntry => ({
    path: path(index),
    type: "file",
    size: data.length,
    mtime: "0",
    mode: 0o644,
    data,
    sparse: false,
  }));
  sync.plan("lease", () => state, manifest);
  const apply = (): Promise<unknown> =>
    sync.apply("lease", () => state, new AbortController().signal, "plan", 0, {
      read: () => Promise.resolve({ bytes: 0, entries }),
    });
  return { state, installs, apply, sync };
}

/** Runs `work` while counting the event loop turns other work gets; `turn` sees each count. */
async function turnsDuring(
  work: () => Promise<unknown>,
  turn: (count: number) => void = () => undefined,
): Promise<{ outcome: unknown; turns: number }> {
  let turns = 0;
  let running = true;
  const next = (): void => {
    if (!running) return;
    turns += 1;
    turn(turns);
    setImmediate(next);
  };
  setImmediate(next);
  const outcome = await work().then(
    () => "applied",
    (error: unknown) => error,
  );
  running = false;
  return { outcome, turns };
}

// Kills: hashing or scanning an archive in one synchronous pass, for one large file or for many
// small ones.
test.each([
  ["one large file", [new Uint8Array(8 * MIB).fill(45)]],
  ["many small files", Array.from({ length: 4096 }, (_, index) => Uint8Array.of(index & 255, 1))],
])("validating %s lets other work run throughout", async (_name, contents) => {
  const f = fixture(contents);
  const { outcome, turns } = await turnsDuring(f.apply);
  expect(outcome).toBe("applied");
  expect(f.installs).toHaveLength(1);
  expect(turns).toBeGreaterThanOrEqual(16);
});

// Kills: an apply that goes on, or installs what it had validated so far, after its lease ended
// while the validation yielded.
test("a lease that ends while its archive is validated installs nothing", async () => {
  const f = fixture([new Uint8Array(16 * MIB)]);
  const { outcome, turns } = await turnsDuring(f.apply, (count) => {
    if (count === 4) f.state.state = "released";
  });
  expect(outcome).toBeInstanceOf(SyncLeaseInvalid);
  expect(turns).toBeLessThan(10);
  expect(f.installs).toEqual([]);
  expect(f.sync.isReady()).toBe(false);
});

// Kills: skipping the digest check, not only the content scan, for content already seen; or
// skipping the content scan of a file whose content was not seen.
test("repeated content is still checked against every entry's digest", async () => {
  const secret = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const clean = new TextEncoder().encode("a".repeat(secret.length));
  const credential = new TextEncoder().encode(secret);
  for (const f of [
    fixture([clean, credential], [clean, clean]),
    fixture([clean, credential], [clean, credential]),
  ]) {
    expect(await f.apply().then(String, (error: unknown) => error)).toBeInstanceOf(SyncReject);
    expect(f.installs).toEqual([]);
  }
  const repeated = fixture([clean, clean]);
  await repeated.apply();
  expect(repeated.installs).toEqual([["f0000", "f0001"]]);
});
