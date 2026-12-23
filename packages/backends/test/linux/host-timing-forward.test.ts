import { expect, test } from "bun:test";

import {
  benchmarkMeasuredMarker,
  benchmarkTimings,
  forwardBenchmarkTimings,
} from "./compiled-host.js";

function timingLine(action: string): string {
  return `HELPER_TIMING_JSON ${JSON.stringify({ kind: "workspace", action, exitCode: 0 })}`;
}

// Kills: warm-up launches counted as measured (or the reverse), other stderr read as a timing, or a line found only at the start of a line.
test("a benchmark host's timing lines split at its marker into warm-up and measured", () => {
  const stderr = [
    "podman: a warning",
    timingLine("pending"),
    `noise ${timingLine("clear")}`,
    benchmarkMeasuredMarker,
    timingLine("pending"),
    "another diagnostic",
    timingLine("measure-tree"),
    timingLine("clear"),
    "",
  ].join("\n");
  const { warmup, measured } = benchmarkTimings(stderr);
  expect(warmup.map(({ action }) => action)).toEqual(["pending", "clear"]);
  expect(measured.map(({ action }) => action)).toEqual(["pending", "measure-tree", "clear"]);
  expect(measured[0]).toEqual({ kind: "workspace", action: "pending", exitCode: 0 });
});

// Kills: a host that never reached its measured phase, or wrote the marker twice, passing for a clean split.
test("a benchmark stderr without exactly one marker is rejected", () => {
  expect(() => benchmarkTimings(timingLine("pending"))).toThrow("marker");
  expect(() =>
    benchmarkTimings([benchmarkMeasuredMarker, benchmarkMeasuredMarker].join("\n")),
  ).toThrow("marker");
  expect(() => benchmarkTimings(`x ${benchmarkMeasuredMarker}`)).toThrow("marker");
});

// Kills: a timing line that is not a JSON object passed on as a record.
test("a timing line that is not a JSON object is rejected", () => {
  expect(() =>
    benchmarkTimings([benchmarkMeasuredMarker, "HELPER_TIMING_JSON [1]"].join("\n")),
  ).toThrow("object");
});

// Kills: measured lines forwarded without the benchmark label, so the report reads them as incidental suite launches, or forwarded without the opt-in.
test("measured records are forwarded labelled benchmark, and only with the timing opt-in", () => {
  const { measured } = benchmarkTimings(
    [benchmarkMeasuredMarker, timingLine("pending")].join("\n"),
  );
  const written: string[] = [];
  forwardBenchmarkTimings(measured, { CELL_HELPER_TIMINGS: "1" }, (line) => written.push(line));
  expect(written).toEqual([
    `HELPER_TIMING_JSON ${JSON.stringify({ kind: "workspace", action: "pending", exitCode: 0, provenance: "benchmark" })}`,
  ]);
  const silent: string[] = [];
  forwardBenchmarkTimings(measured, {}, (line) => silent.push(line));
  forwardBenchmarkTimings(measured, { CELL_HELPER_TIMINGS: "0" }, (line) => silent.push(line));
  expect(silent).toEqual([]);
});
