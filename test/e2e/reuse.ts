import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { bulkDirectory, commitFixture } from "./fixture.js";
import {
  cli,
  type ClientConfig,
  type Clock,
  recordRun,
  type RunSample,
  type SpawnSource,
} from "./harness.js";

/** The production warm-overhead target a reused workspace must meet (C32). */
export const reuseWarmOverheadP50MaxS = 1;

/**
 * The sync-apply wire size of an archive that carries exactly one regular file of at most 512
 * bytes whose mtime has a millisecond fraction: one PAX header block and its one record block
 * (the fractional mtime), the ustar header, the padded data block and the two end blocks.
 */
export const oneFileArchiveBytes = 512 + 512 + 512 + 512 + 1024;

// A fixed mtime with a 250 ms fraction: exact in binary, so the client reads the same
// millisecond on every host, and fractional, so the archive carries its PAX record.
const changedMtimeS = 1_700_000_000.25;

/** Rewrites one bulk file with a fixed size and mtime, commits it, and returns its path. */
export async function changeBulkFile(worktree: string, index: number): Promise<string> {
  const name = "file-" + String(index).padStart(5, "0") + ".txt";
  const path = join(worktree, bulkDirectory, name);
  await writeFile(path, "changed " + String(index).padStart(5, "0") + "\n");
  await utimes(path, changedMtimeS + index, changedMtimeS + index);
  await commitFixture(worktree, "change " + name);
  return bulkDirectory + "/" + name;
}

export type ReuseSeries = {
  cold: RunSample;
  warm: { changed: string; sample: RunSample }[];
};

/**
 * One cold lease, then `warm` leases that each follow a one-file change, so every warm lease is
 * the second lease of a two-lease pair whose first lease left its workspace retained.
 */
export async function reuseSeries(
  worktree: string,
  config: ClientConfig,
  granted: Set<string>,
  options: {
    warm: number;
    command?: readonly [string, ...string[]];
    spawnSource?: SpawnSource;
    clock?: Clock;
  },
): Promise<ReuseSeries> {
  const run = (): Promise<RunSample> =>
    recordRun(
      cli(worktree, "test", options.command ?? ["/bin/true"]),
      config,
      granted,
      options.spawnSource,
      options.clock,
    );
  const cold = await run();
  const warm: ReuseSeries["warm"] = [];
  for (let index = 0; index < options.warm; index++) {
    const changed = await changeBulkFile(worktree, index);
    warm.push({ changed, sample: await run() });
  }
  return { cold, warm };
}
