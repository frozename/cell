import { expect, test } from "bun:test";

import { ciCellOverheadP50MaxS, overheadReport, type RunSample } from "./e2e/harness.js";
import {
  ciReuseCellOverheadP50MaxS,
  oneFileArchiveBytes,
  reuseCiFailures,
  reuseReport,
  reuseWarmPodmanSpawns,
} from "./e2e/reuse.js";

type Launches = Record<string, Record<string, number>>;

const baseline = { cycleS: 0.2, execS: 0.1 };
const host = { parallelism: 4, podman: "podman version fixture" };

function pinnedLaunches(): Launches {
  return Object.fromEntries(
    Object.entries(reuseWarmPodmanSpawns).map(([verb, counts]) => [verb, { ...counts }]),
  );
}

/** The pinned launches with `count` launches of `subcommand` added to (or taken from) `verb`. */
function launchesWith(verb: string, subcommand: string, count: number): Launches {
  const launches = pinnedLaunches();
  const counts = (launches[verb] ??= {});
  counts[subcommand] = (counts[subcommand] ?? 0) + count;
  return launches;
}

/** Twelve adopting leases whose warm overhead p50 is `overheadS` on a one-lifecycle baseline. */
function reportFor(
  overheadS: number,
  spawns: Launches | "unrecorded" = pinnedLaunches(),
): ReturnType<typeof overheadReport> {
  const sample = (): RunSample => ({
    rc: 0,
    stdout: "",
    stderr: "",
    totalS: overheadS + baseline.cycleS + baseline.execS,
    exchanges: [],
    verbs: {
      acquire: 0.3,
      connect: 0,
      hello: 0.001,
      syncPlan: 0.01,
      syncApply: 0.2,
      prepare: 0.4,
      exec: 0.3,
      release: 0.1,
    },
    childS: 0.1,
    syncApplyBytes: oneFileArchiveBytes,
    ...(spawns === "unrecorded" ? {} : { spawns }),
  });
  return overheadReport(Array.from({ length: 12 }, sample), baseline, host, 1);
}

// Kills: a changed reuse bound, an allowance other than 0.5 s over the fresh-workspace bound, a strict comparison at the bound, or rounding the overhead away from the boundary.
test("the reuse CI bound is the fresh-workspace bound plus 0.5 s, inclusive", () => {
  expect(ciCellOverheadP50MaxS).toBe(1.5);
  expect(ciReuseCellOverheadP50MaxS).toBe(2);
  expect(reportFor(2).cellOverheadP50S).toBe(2);
  expect(reuseCiFailures(reportFor(2))).toEqual([]);
  expect(reportFor(2.001).cellOverheadP50S).toBe(2.001);
  expect(reuseCiFailures(reportFor(2.001))).toEqual([
    "cellOverheadP50S: 2.001 s is over the 2 s CI bound",
  ]);
});

// Kills: checking an adopting lease against the fresh-workspace bound, which fails a slow shared runner whose launch counts are unchanged.
test.each([1.004, 1.252, 1.473, 1.543, 1.562])(
  "a warm overhead of %d s measured on a shared runner with the pinned launches passes",
  (overheadS) => {
    expect(reuseCiFailures(reportFor(overheadS))).toEqual([]);
  },
);

// Kills: pinning only the acquire launches, ignoring a subcommand the pinned lease never runs, accepting a lease that stopped launching its adopt helper, or leaving an added launch to the timing bound, which its 0.1 s never reaches.
test.each<[string, string, number, string]>([
  ["acquire", "unshare", 1, "acquire: 2 podman unshare per lease, expected 1"],
  ["acquire", "inspect", 1, "acquire: 1 podman inspect per lease, expected 0"],
  ["acquire", "unshare", -1, "acquire: 0 podman unshare per lease, expected 1"],
  ["syncPlan", "unshare", 1, "syncPlan: 1 podman unshare per lease, expected 0"],
  ["syncApply", "unshare", 1, "syncApply: 3 podman unshare per lease, expected 2"],
  ["prepare", "inspect", 1, "prepare: 1 podman inspect per lease, expected 0"],
  ["exec", "exec", 1, "exec: 3 podman exec per lease, expected 2"],
  ["release", "rm", 1, "release: 2 podman rm per lease, expected 1"],
])(
  "a lease with %s %s launches changed by %d fails on the launch count, not on timing",
  (verb, subcommand, count, failure) => {
    // A launch costs about 0.1 s; a fast and a slow shared runner, each one launch slower.
    for (const overheadS of [1.004 + 0.1, 1.351 + 0.1]) {
      const report = reportFor(overheadS, launchesWith(verb, subcommand, count));
      expect(report.cellOverheadP50S).toBeLessThanOrEqual(ciCellOverheadP50MaxS);
      expect(reuseCiFailures(report)).toEqual([failure]);
    }
  },
);

// Kills: treating a report without launch counts as a lease with the pinned launches.
test("a report without launch counts fails", () => {
  expect(reuseCiFailures(reportFor(1.004, "unrecorded"))).toEqual([
    "podmanSpawns: no launch counts in the report",
  ]);
});

// Kills: dropping the timing bound once the launches are pinned, or reporting only the first failure.
test("a slowdown with unchanged launches fails on the timing bound", () => {
  expect(reuseCiFailures(reportFor(2.5))).toEqual([
    "cellOverheadP50S: 2.5 s is over the 2 s CI bound",
  ]);
  expect(reuseCiFailures(reportFor(2.5, launchesWith("acquire", "unshare", 5)))).toEqual([
    "acquire: 6 podman unshare per lease, expected 1",
    "cellOverheadP50S: 2.5 s is over the 2 s CI bound",
  ]);
});

// Kills: relaxing the production warm target with the CI bound, a non-strict production comparison, changing the nested production gates, or publishing the fresh-workspace CI bound in the reuse report.
test("the published reuse report keeps the production figures and states its CI bound", () => {
  const published = (overheadS: number): ReturnType<typeof reuseReport> =>
    reuseReport({ files: 1000, coldSyncApplyBytes: 2_062_848, overhead: reportFor(overheadS) });
  const overhead = reportFor(1.2);
  expect(published(1.2)).toEqual({
    schema: "cell-e2e-reuse/v1",
    files: 1000,
    coldSyncApplyBytes: 2_062_848,
    warmSyncApplyBytes: 3072,
    warmOverheadP50S: 1.2,
    warmOverheadP50MaxS: 1,
    warmOverheadGateMet: false,
    overhead: { ...overhead, gates: { ...overhead.gates, ciCellOverheadP50MaxS: 2 } },
  });
  expect(published(1.2).overhead.gates).toMatchObject({
    productionP50MaxS: 1,
    productionP90MaxS: 1.5,
    productionGateMet: false,
    productionP90GateMet: false,
  });
  expect(published(0.6).overhead.gates).toMatchObject({
    productionGateMet: true,
    productionP90GateMet: true,
  });
  expect(published(0.999).warmOverheadGateMet).toBe(true);
  expect(published(1).warmOverheadGateMet).toBe(false);
  expect(Object.keys(published(1.2))).toEqual([
    "schema",
    "files",
    "coldSyncApplyBytes",
    "warmSyncApplyBytes",
    "warmOverheadP50S",
    "warmOverheadP50MaxS",
    "warmOverheadGateMet",
    "overhead",
  ]);
});
