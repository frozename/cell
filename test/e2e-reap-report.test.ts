import { expect, test } from "bun:test";

import { overheadReport, type RunSample } from "./e2e/harness.js";
import {
  captureReapTimings,
  parseReapLine,
  reapSettleLimitMs,
  reapStats,
  type ReapTiming,
  singleExecReport,
  withReap,
} from "./e2e/reap-report.js";

const line = (stop: number, start: number, scratch: number, outcome = "ok"): string =>
  `CELL_REAP_TIMINGS {"schema":"cell-reap-timings/v2","stopMs":${String(stop)},"startMs":${String(start)},"scratchMs":${String(scratch)},"scratchOutcome":"${outcome}"}`;

const timing = (
  stopMs: number,
  startMs: number,
  scratchMs: number,
  scratchOutcome: ReapTiming["scratchOutcome"] = "ok",
): ReapTiming => ({ stopMs, startMs, scratchMs, scratchOutcome });

// Kills: taking an unrelated stderr line, a line with a missing stage or proof outcome, or one
// with an unknown outcome, for a reap measurement.
test("only complete reap lines parse, and the capture lets other stderr through", () => {
  expect(parseReapLine(line(1, 2, 3))).toEqual(timing(1, 2, 3));
  expect(parseReapLine(line(1, 2, 3, "superseded"))).toEqual(timing(1, 2, 3, "superseded"));
  expect(parseReapLine("something else")).toBeUndefined();
  expect(parseReapLine('CELL_REAP_TIMINGS {"stopMs":1}')).toBeUndefined();
  expect(parseReapLine(line(1, 2, 3, "maybe"))).toBeUndefined();
  expect(parseReapLine('CELL_REAP_TIMINGS {"stopMs":1,"startMs":2,"scratchMs":3}')).toBeUndefined();
  const capture = captureReapTimings(() => 100);
  try {
    console.error(line(4, 5, 6));
    expect(capture.reaps).toEqual([{ timing: timing(4, 5, 6), beganMs: 85 }]);
  } finally {
    capture.restore();
  }
});

// Kills: nearest-rank stats taken over the wrong stage, a proof the release cut short counted as
// a scratch check duration, uncounted outcomes, or a stats block for no measurements.
test("reap stats are per-stage nearest-rank percentiles and absent without data", () => {
  expect(reapStats([])).toBeUndefined();
  const timings: ReapTiming[] = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((ms) =>
    timing(ms, ms * 2, 1),
  );
  expect(reapStats(timings)).toEqual({
    n: 10,
    stopMs: { p50: 50, p90: 90 },
    startMs: { p50: 100, p90: 180 },
    scratchMs: { p50: 1, p90: 1 },
    scratchOutcomes: { ok: 10, failed: 0, superseded: 0 },
  });
  const repeat = (count: number, value: ReapTiming): ReapTiming[] =>
    Array.from({ length: count }, () => value);
  const mixed = [
    ...repeat(5, timing(1, 1, 1)),
    ...repeat(5, timing(1, 1, 3, "failed")),
    ...repeat(10, timing(1, 1, 5_050, "superseded")),
  ];
  expect(reapStats(mixed)).toMatchObject({
    n: 20,
    scratchMs: { p50: 1, p90: 3 },
    scratchOutcomes: { ok: 5, failed: 5, superseded: 10 },
  });
  expect(reapStats([timing(1, 2, 3, "superseded")])).toEqual({
    n: 1,
    stopMs: { p50: 1, p90: 1 },
    startMs: { p50: 2, p90: 2 },
    scratchOutcomes: { ok: 0, failed: 0, superseded: 1 },
  });
});

// Kills: a settle window no longer than Podman's wait for the exit file of an exec whose unit was
// removed (about 5 s), which drops a reap line that lands that late.
test("the settle window outlasts Podman's exit-file wait", () => {
  expect(reapSettleLimitMs).toBeGreaterThan(5_000);
});

// Kills: returning before a late reap line lands, matching it by when it lands instead of when
// its reap began, or waiting for lines that are not expected.
test("a sample waits for a late reap line and no longer", async () => {
  let now = 0;
  const capture = captureReapTimings(() => now);
  try {
    const late = await withReap(capture, 1, async () => {
      now = 100;
      setTimeout(() => {
        // Its reap began at 10, inside the sample; the line lands 5 s after the sample returned.
        now = 5_100;
        console.error(line(1, 2, 5_087, "failed"));
      }, 80);
      await Promise.resolve();
      return "done";
    });
    expect(late).toEqual({ value: "done", reap: [timing(1, 2, 5_087, "failed")] });
    const started = performance.now();
    const none = await withReap(capture, 0, () => Promise.resolve(1));
    expect(none.reap).toEqual([]);
    expect(performance.now() - started).toBeLessThan(40);
  } finally {
    capture.restore();
  }
});

// Kills: counting a line that lands during the next sample in that sample's window, which drops
// the next sample's own line from it.
test("a line later than its sample's window is never counted in the next sample", async () => {
  let now = 0;
  const capture = captureReapTimings(() => now);
  try {
    const first = await withReap(
      capture,
      1,
      () => {
        now = 100;
        return Promise.resolve("first");
      },
      100,
    );
    expect(first.reap).toEqual([]);
    const second = await withReap(capture, 1, () => {
      // The first sample's line, whose reap began at 10, lands while the second runs.
      now = 5_100;
      console.error(line(1, 2, 5_087));
      now = 5_300;
      console.error(line(3, 4, 100));
      now = 5_400;
      return Promise.resolve("second");
    });
    expect(second.reap).toEqual([timing(3, 4, 100)]);
    expect(capture.reaps.map(({ beganMs }) => beganMs)).toEqual([10, 5_193]);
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
  const timings: ReapTiming[] = [timing(5, 6, 7)];
  expect(singleExecReport(base, timings)).toMatchObject({
    schema: "cell-e2e-reap-single/v2",
    samples: 10,
    execOverheadS: { p50S: 0.4, p90S: 0.4 },
    verbsExecP50S: 0.5,
    verbsReleaseP50S: 0.2,
    cellOverheadP50S: 0.5,
    reap: { n: 1, stopMs: { p50: 5, p90: 5 }, startMs: { p50: 6, p90: 6 } },
  });
  expect(singleExecReport(base, []).reap).toBeUndefined();
});
