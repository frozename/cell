import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  aggregateTimings,
  percentile,
  renderMarkdown,
  type TimingSample,
} from "../scripts/helper-timing-report.js";
import { ROOT } from "./repo.js";

function line(sample: Partial<TimingSample> & { exitMs: number }): string {
  return `HELPER_TIMING_JSON ${JSON.stringify({
    kind: "workspace",
    action: "pending",
    identityCheckMs: 0.1,
    processStartMs: 1,
    firstByteMs: null,
    postExitFirstByteMs: null,
    ...sample,
  })}`;
}

// Kills: an off-by-one nearest-rank (interpolating or rounding down) percentile.
test("percentiles use the nearest rank", () => {
  const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  expect(percentile(ten, 0.5)).toBe(5);
  expect(percentile(ten, 0.9)).toBe(9);
  expect(percentile([7], 0.9)).toBe(7);
  expect(percentile([], 0.5)).toBeNull();
});

// Kills: merging helper kinds or actions into one row, or p50 and p90 taken from unsorted input.
test("lines are grouped per kind and action with p50 and p90", () => {
  const exits = [50, 10, 40, 20, 30, 100, 90, 80, 70, 60];
  const text = [
    "bun test v1.4.3",
    ...exits.map((exitMs) => line({ exitMs })),
    line({ kind: "dependency", action: "verify", exitMs: 5 }),
    line({ action: "sweep", exitMs: 7 }),
    "(pass) some test [1ms]",
  ].join("\n");
  const report = aggregateTimings(text);
  expect(report.samples).toBe(12);
  expect(report.malformed).toBe(0);
  expect(
    report.rows.map(({ kind, action, count }) => `${kind}/${action}/${String(count)}`),
  ).toEqual(["dependency/verify/1", "workspace/pending/10", "workspace/sweep/1"]);
  const pending = report.rows.find((row) => row.action === "pending");
  expect(pending?.exitMs).toEqual({ count: 10, p50: 50, p90: 90 });
  expect(pending?.identityCheckMs).toEqual({ count: 10, p50: 0.1, p90: 0.1 });
});

// Kills: first-byte percentiles counting launches that wrote nothing as zero.
test("the first byte is aggregated over launches that wrote one", () => {
  const report = aggregateTimings(
    [
      line({ action: "inspect", firstByteMs: 10, exitMs: 12 }),
      line({ action: "inspect", firstByteMs: 30, exitMs: 32 }),
      line({ action: "inspect", firstByteMs: null, exitMs: 20 }),
      line({ action: "clear", exitMs: 9 }),
    ].join("\n"),
  );
  const inspect = report.rows.find((row) => row.action === "inspect");
  expect(inspect?.count).toBe(3);
  expect(inspect?.firstByteMs).toEqual({ count: 2, p50: 10, p90: 30 });
  const clear = report.rows.find((row) => row.action === "clear");
  expect(clear?.firstByteMs).toEqual({ count: 0, p50: null, p90: null });
});

// Kills: a line interleaved with other stderr being dropped, or a bad line being counted or crashing the report.
test("prefixed lines are found mid-line and malformed ones are counted, not aggregated", () => {
  const report = aggregateTimings(
    [
      `noise ${line({ exitMs: 3 })}`,
      "HELPER_TIMING_JSON {not json",
      'HELPER_TIMING_JSON {"kind":"other","action":"x","identityCheckMs":1,"processStartMs":1,"firstByteMs":null,"exitMs":1}',
      'HELPER_TIMING_JSON {"kind":"workspace","action":"x","identityCheckMs":-1,"processStartMs":1,"firstByteMs":null,"exitMs":1}',
      'HELPER_TIMING_JSON {"kind":"workspace","action":"x","identityCheckMs":1,"processStartMs":1,"firstByteMs":"1","exitMs":1}',
      "HELPER_TIMING_JSON []",
      line({ action: "Run Tests: workspace=a/b", exitMs: 1 }),
      line({ firstByteMs: 1, postExitFirstByteMs: 2, exitMs: 1 }),
    ].join("\n"),
  );
  expect(report.samples).toBe(1);
  expect(report.malformed).toBe(7);
  expect(report.rows).toHaveLength(1);
});

// Kills: an empty log rendering a table with no rows or hiding that nothing was recorded.
test("the markdown has a header per phase and says so when nothing was recorded", () => {
  const empty = renderMarkdown(aggregateTimings(""));
  expect(empty).toContain("No HELPER_TIMING_JSON lines were recorded.");
  expect(empty).not.toContain("| kind |");
  const filled = renderMarkdown(
    aggregateTimings(line({ action: "inspect", firstByteMs: 2.5, exitMs: 4 })),
  );
  expect(filled).toContain(
    "| kind | action | count | identity p50 | identity p90 | start p50 | start p90 | first byte p50 | first byte p90 | exit p50 | exit p90 |",
  );
  expect(filled).toContain(
    "| workspace | inspect | 1 | 0.10 | 0.10 | 1.00 | 1.00 | 2.50 | 2.50 | 4.00 | 4.00 |",
  );
});

// Kills: the command line writing no JSON or Markdown, failing on a missing log, or exiting non-zero for an empty one.
test("the script writes JSON and Markdown and tolerates a missing or empty log", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cell-timing-report-"));
  try {
    const log = join(directory, "stderr.log");
    await writeFile(log, `${line({ exitMs: 8 })}\n`);
    const run = async (input: string, output: string): Promise<number> =>
      await Bun.spawn({
        cmd: [process.execPath, join(ROOT, "scripts/helper-timing-report.ts"), input, output],
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
      }).exited;
    expect(await run(log, join(directory, "out"))).toBe(0);
    const json: unknown = JSON.parse(
      await readFile(join(directory, "out/helper-timings.json"), "utf8"),
    );
    expect(json).toMatchObject({ samples: 1, rows: [{ kind: "workspace", action: "pending" }] });
    expect(await readFile(join(directory, "out/helper-timings.md"), "utf8")).toContain(
      "| workspace | pending | 1 |",
    );
    expect(await run(join(directory, "absent.log"), join(directory, "none"))).toBe(0);
    expect(await readFile(join(directory, "none/helper-timings.md"), "utf8")).toContain(
      "No HELPER_TIMING_JSON",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Kills: a post-exit first byte folded into the first-byte percentiles, or lost from the report.
test("a post-exit first byte is counted apart and never enters the first-byte percentiles", () => {
  const report = aggregateTimings(
    [
      line({ action: "inspect", firstByteMs: 10, exitMs: 12 }),
      line({ action: "inspect", postExitFirstByteMs: 40, exitMs: 12 }),
      line({ action: "inspect", exitMs: 12 }),
    ].join("\n"),
  );
  const inspect = report.rows.find((row) => row.action === "inspect");
  expect(inspect?.postExitFirstBytes).toBe(1);
  expect(inspect?.firstByteMs).toEqual({ count: 1, p50: 10, p90: 10 });
});
