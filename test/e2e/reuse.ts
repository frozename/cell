import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { bulkDirectory, commitFixture } from "./fixture.js";
import {
  ciCellOverheadP50MaxS,
  cli,
  type ClientConfig,
  type Clock,
  type overheadReport,
  recordRun,
  type RunSample,
  type SpawnSource,
} from "./harness.js";

type OverheadReport = ReturnType<typeof overheadReport>;
type LaunchCounts = Readonly<Partial<Record<string, Readonly<Record<string, number>>>>>;

/** The production warm-overhead target a reused workspace must meet (C32). */
export const reuseWarmOverheadP50MaxS = 1;

// An adopting acquire makes one helper launch that a fresh-workspace acquire does not: 0.27 to
// 0.47 s at p50 on shared CI runners, where the whole lease measured 1.00 to 1.56 s of overhead
// with identical launch counts. The fresh-workspace bound alone fails a slow runner that
// regressed nothing.
const ciAdoptingAcquireAllowanceS = 0.5;

/**
 * CI bound on the warm overhead p50 of a lease that adopts a retained workspace (C32), checked
 * inclusively. A coarse guard for shared runners: the pinned launch counts below are what catch
 * an added launch, and reuseWarmOverheadP50MaxS stays the target the report is judged against.
 */
export const ciReuseCellOverheadP50MaxS = ciCellOverheadP50MaxS + ciAdoptingAcquireAllowanceS;

/**
 * The Podman launches of one warm adopting lease on the Linux backend as C32 runs it, by verb
 * and subcommand. A launch costs about 0.1 s, less than the spread between two shared runners,
 * so no timing bound can see one more of them; this count does, on any runner. A change that
 * adds or removes a launch on purpose changes this table in the same commit.
 */
export const reuseWarmPodmanSpawns: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  acquire: { unshare: 1 },
  connect: {},
  hello: {},
  syncPlan: {},
  syncApply: { unshare: 2 },
  prepare: { create: 1, exec: 1, start: 1, unshare: 2, volume: 2 },
  exec: { exec: 2, start: 1, stop: 1 },
  release: { rm: 1, volume: 1 },
};

/**
 * The sync-apply wire size of an archive that carries exactly one regular file of at most 512
 * bytes whose mtime has a millisecond fraction: one PAX header block and its one record block
 * (the fractional mtime), the ustar header, the padded data block and the two end blocks.
 */
export const oneFileArchiveBytes = 512 + 512 + 512 + 512 + 1024;

function union(left: readonly string[], right: readonly string[]): string[] {
  return [...new Set([...left, ...right])];
}

function launchFailures(counted: LaunchCounts): string[] {
  const failures: string[] = [];
  for (const verb of union(Object.keys(reuseWarmPodmanSpawns), Object.keys(counted))) {
    const pinned = reuseWarmPodmanSpawns[verb] ?? {};
    const actual = counted[verb] ?? {};
    for (const name of union(Object.keys(pinned), Object.keys(actual)).sort()) {
      const got = actual[name] ?? 0;
      const want = pinned[name] ?? 0;
      if (got !== want)
        failures.push(`${verb}: ${String(got)} podman ${name} per lease, expected ${String(want)}`);
    }
  }
  return failures;
}

/**
 * Why a C32 report fails CI: a Podman launch count that differs from the pinned lease, or a
 * warm overhead p50 over the CI bound. Empty when it passes.
 */
export function reuseCiFailures(
  report: Readonly<{ cellOverheadP50S: number; podmanSpawns?: LaunchCounts }>,
): readonly string[] {
  return [
    ...(report.podmanSpawns === undefined
      ? ["podmanSpawns: no launch counts in the report"]
      : launchFailures(report.podmanSpawns)),
    ...(report.cellOverheadP50S <= ciReuseCellOverheadP50MaxS
      ? []
      : [
          `cellOverheadP50S: ${String(report.cellOverheadP50S)} s is over the ` +
            `${String(ciReuseCellOverheadP50MaxS)} s CI bound`,
        ]),
  ];
}

type ReuseReport = {
  schema: "cell-e2e-reuse/v1";
  files: number;
  coldSyncApplyBytes: number | undefined;
  warmSyncApplyBytes: number;
  warmOverheadP50S: number;
  warmOverheadP50MaxS: number;
  warmOverheadGateMet: boolean;
  overhead: OverheadReport;
};

/**
 * The C32 report CI publishes for a cold lease of `files` files and its warm overhead. Its
 * overhead gates state the CI bound this scenario is checked against; the production figures
 * are the ones every overhead report carries.
 */
export function reuseReport(input: {
  files: number;
  coldSyncApplyBytes: number | undefined;
  overhead: OverheadReport;
}): ReuseReport {
  const { files, coldSyncApplyBytes, overhead } = input;
  return {
    schema: "cell-e2e-reuse/v1",
    files,
    coldSyncApplyBytes,
    warmSyncApplyBytes: oneFileArchiveBytes,
    warmOverheadP50S: overhead.cellOverheadP50S,
    warmOverheadP50MaxS: reuseWarmOverheadP50MaxS,
    warmOverheadGateMet: overhead.cellOverheadP50S < reuseWarmOverheadP50MaxS,
    overhead: {
      ...overhead,
      gates: { ...overhead.gates, ciCellOverheadP50MaxS: ciReuseCellOverheadP50MaxS },
    },
  };
}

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
