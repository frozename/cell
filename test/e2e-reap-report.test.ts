import { expect, test } from "bun:test";

import { overheadReport, type RunSample } from "./e2e/harness.js";
import {
  captureReapTimings,
  parseReapLine,
  reapStats,
  type ReapTiming,
  singleExecReport,
  withReap,
} from "./e2e/reap-report.js";

const line = (stop: number, start: number, scratch: number): string =>
  `CELL_REAP_TIMINGS {"schema":"cell-reap-timings/v1","stopMs":${String(stop)},"startMs":${String(start)},"scratchMs":${String(scratch)}}`;

// Kills: taking an unrelated stderr line, or a line with a missing stage, for a reap measurement.
test("only complete reap lines parse, and the capture lets other stderr through", () => {
  expect(parseReapLine(line(1, 2, 3))).toEqual({ stopMs: 1, startMs: 2, scratchMs: 3 });
  expect(parseReapLine("something else")).toBeUndefined();
  expect(parseReapLine('CELL_REAP_TIMINGS {"stopMs":1}')).toBeUndefined();
  const capture = captureReapTimings();
  try {
    console.error(line(4, 5, 6));
    expect(capture.timings).toEqual([{ stopMs: 4, startMs: 5, scratchMs: 6 }]);
  } finally {
    capture.restore();
  }
});

// Kills: nearest-rank stats taken over the wrong stage, or a stats block for no measurements.
test("reap stats are per-stage nearest-rank percentiles and absent without data", () => {
  expect(reapStats([])).toBeUndefined();
  const timings: ReapTiming[] = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((ms) => ({
    stopMs: ms,
    startMs: ms * 2,
    scratchMs: 1,
  }));
  expect(reapStats(timings)).toEqual({
    n: 10,
    stopMs: { p50: 50, p90: 90 },
    startMs: { p50: 100, p90: 180 },
    scratchMs: { p50: 1, p90: 1 },
  });
});

// Kills: returning before a late reap line lands, or waiting for lines that are not expected.
test("a sample waits for the reap lines it expects and no longer", async () => {
  const capture = captureReapTimings();
  try {
    const late = await withReap(capture, 1, async () => {
      setTimeout(() => {
        console.error(line(1, 1, 1));
      }, 80);
      await Promise.resolve();
      return "done";
    });
    expect(late).toEqual({ value: "done", reap: [{ stopMs: 1, startMs: 1, scratchMs: 1 }] });
    const started = performance.now();
    const none = await withReap(capture, 0, () => Promise.resolve(1));
    expect(none.reap).toEqual([]);
    expect(performance.now() - started).toBeLessThan(40);
  } finally {
    capture.restore();
  }
});

function sample(totalS: number): RunSample {
  return {
    rc: 0,
    stdout: "",
    stderr: "",
    totalS,
    exchanges: [],
    verbs: {
      acquire: 0.1,
      connect: 0.01,
      hello: 0.02,
      syncPlan: 0.03,
      syncApply: 0.04,
      prepare: 0.14,
      exec: 0.5,
      release: 0.2,
    },
    childS: 0.1,
    syncApplyBytes: 1024,
    cacheHit: true,
  };
}

// Kills: reporting the wrong verb for exec or release, or dropping the reap stages from the single-exec report.
test("the single-exec report carries the overhead, verb medians and reap stages", () => {
  const samples = Array.from({ length: 12 }, () => sample(3));
  const base = overheadReport(samples, { cycleS: 1, execS: 0.5 }, { parallelism: 2, podman: "p" });
  const timings: ReapTiming[] = [{ stopMs: 5, startMs: 6, scratchMs: 7 }];
  expect(singleExecReport(base, timings)).toMatchObject({
    schema: "cell-e2e-reap-single/v1",
    samples: 10,
    execOverheadS: { p50S: 0.4, p90S: 0.4 },
    verbsExecP50S: 0.5,
    verbsReleaseP50S: 0.2,
    cellOverheadP50S: 0.5,
    reap: { n: 1, stopMs: { p50: 5, p90: 5 }, startMs: { p50: 6, p90: 6 } },
  });
  expect(singleExecReport(base, []).reap).toBeUndefined();
});
