import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  aggregateTimings,
  decisionMinimum,
  percentile,
  renderMarkdown,
  type TimingSample,
} from "../scripts/helper-timing-report.js";
import { ROOT } from "./repo.js";

function line(sample: Partial<TimingSample> & { exitMs: number }): string {
  return `HELPER_TIMING_JSON ${JSON.stringify({
    kind: "workspace",
    action: "pending",
    mode: "source",
    identityCheckMs: 0.1,
    processStartMs: 1,
    firstByteMs: null,
    postExitFirstByteMs: null,
    exitCode: 0,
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
  expect(report.rows.map(({ mode }) => mode)).toEqual(["source", "source", "source"]);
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

// Kills: a line with no exit status, a status no process can have, or a provenance nothing writes, aggregated as a sample.
test("a line without a valid exit status or with an unknown provenance is malformed", () => {
  const statusless = JSON.parse(line({ exitMs: 1 }).slice("HELPER_TIMING_JSON ".length)) as Record<
    string,
    unknown
  >;
  delete statusless["exitCode"];
  const report = aggregateTimings(
    [
      `HELPER_TIMING_JSON ${JSON.stringify(statusless)}`,
      `HELPER_TIMING_JSON ${JSON.stringify({ ...statusless, exitCode: null })}`,
      `HELPER_TIMING_JSON ${JSON.stringify({ ...statusless, exitCode: 1.5 })}`,
      `HELPER_TIMING_JSON ${JSON.stringify({ ...statusless, exitCode: -1 })}`,
      `HELPER_TIMING_JSON ${JSON.stringify({ ...statusless, exitCode: 256 })}`,
      `HELPER_TIMING_JSON ${JSON.stringify({ ...statusless, exitCode: 0, provenance: "wrapper" })}`,
      `HELPER_TIMING_JSON ${JSON.stringify({ ...statusless, exitCode: 0, provenance: "benchmark" })}`,
      `HELPER_TIMING_JSON ${JSON.stringify({ ...statusless, exitCode: 255 })}`,
    ].join("\n"),
  );
  expect(report.malformed).toBe(6);
  expect(report.samples).toBe(2);
});

// Kills: benchmark and suite launches merged into one row, launches with different outcomes merged, or suite rows sorted ahead of the benchmark.
test("rows are split per provenance and exit status, benchmark rows first", () => {
  const report = aggregateTimings(
    [
      line({ exitMs: 40 }),
      line({ exitMs: 41, exitCode: 1 }),
      line({ exitMs: 42, exitCode: 143 }),
      line({ mode: "entry-compiled", provenance: "benchmark", exitMs: 20 }),
      line({ mode: "entry-compiled", provenance: "benchmark", exitMs: 22 }),
    ].join("\n"),
  );
  expect(
    report.rows.map(
      ({ provenance, mode, exitCode, count }) =>
        `${provenance}/${mode}/${String(exitCode)}/${String(count)}`,
    ),
  ).toEqual([
    "benchmark/entry-compiled/0/2",
    "suite/source/0/1",
    "suite/source/1/1",
    "suite/source/143/1",
  ]);
  expect(report.rows[0]?.exitMs).toEqual({ count: 2, p50: 20, p90: 22 });
});

function rowsOf(count: number, sample: Partial<TimingSample>): string[] {
  return Array.from({ length: count }, () => line({ exitMs: 30, ...sample }));
}

// Kills: decision data taken from suite launches, from launches that did not exit 0, or from a row too thin to read a p50 and p90 from.
test("only benchmark rows with exit status 0 and enough launches are decision data", () => {
  const enough = { mode: "entry-compiled", provenance: "benchmark" } as const;
  const report = aggregateTimings(
    [
      ...rowsOf(decisionMinimum, { ...enough, action: "pending" }),
      ...rowsOf(decisionMinimum - 1, { ...enough, action: "clear" }),
      ...rowsOf(decisionMinimum, { ...enough, action: "sweep", exitCode: 1 }),
      ...rowsOf(decisionMinimum, { action: "inspect" }),
    ].join("\n"),
  );
  expect(report.decisionMinimum).toBe(decisionMinimum);
  expect(
    report.rows.map(
      ({ provenance, action, decision }) => `${provenance}/${action}/${String(decision)}`,
    ),
  ).toEqual([
    "benchmark/clear/false",
    "benchmark/pending/true",
    "benchmark/sweep/false",
    "suite/inspect/false",
  ]);
});

// Kills: source-mode and entry-mode launches of one action merged into one row, so compiled-helper cost is read from source launches.
test("rows are split per launch mode", () => {
  const report = aggregateTimings(
    [
      line({ exitMs: 40 }),
      line({ mode: "entry-compiled", identityCheckMs: 0.5, exitMs: 20 }),
      line({ mode: "entry-compiled", identityCheckMs: 0.7, exitMs: 22 }),
      line({ mode: "entry-script", exitMs: 30 }),
    ].join("\n"),
  );
  expect(
    report.rows.map(({ action, mode, count }) => `${action}/${mode}/${String(count)}`),
  ).toEqual(["pending/entry-compiled/2", "pending/entry-script/1", "pending/source/1"]);
  expect(report.rows[0]?.identityCheckMs).toEqual({ count: 2, p50: 0.5, p90: 0.7 });
});

// Kills: a line with no launch mode, or one the launcher never writes, aggregated as a sample.
test("a line without a known launch mode is malformed", () => {
  const modeless = {
    kind: "workspace",
    action: "pending",
    identityCheckMs: 0.1,
    processStartMs: 1,
    firstByteMs: null,
    postExitFirstByteMs: null,
    exitMs: 1,
  };
  const report = aggregateTimings(
    [
      `HELPER_TIMING_JSON ${JSON.stringify(modeless)}`,
      `HELPER_TIMING_JSON ${JSON.stringify({ ...modeless, mode: "compiled" })}`,
    ].join("\n"),
  );
  expect(report.samples).toBe(0);
  expect(report.malformed).toBe(2);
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
    "| provenance | kind | action | mode | status | count | decision | identity p50 | identity p90 | start p50 | start p90 | first byte n | first byte p50 | first byte p90 | post-exit | exit p50 | exit p90 |",
  );
  expect(filled).toContain(
    "| suite | workspace | inspect | source | 0 | 1 | no | 0.10 | 0.10 | 1.00 | 1.00 | 1 | 2.50 | 2.50 | 0 | 4.00 | 4.00 |",
  );
});

// Kills: the markdown hiding which rows are decision data, or counting benchmark and suite launches together in its summary.
test("the markdown marks decision rows and counts launches per provenance", () => {
  const markdown = renderMarkdown(
    aggregateTimings(
      [
        ...rowsOf(decisionMinimum, { mode: "entry-compiled", provenance: "benchmark" }),
        line({ action: "inspect", exitMs: 9 }),
      ].join("\n"),
    ),
  );
  expect(markdown).toContain(
    `${String(decisionMinimum + 1)} helper launches (${String(decisionMinimum)} benchmark, 1 suite)`,
  );
  expect(markdown).toContain(
    `| benchmark | workspace | pending | entry-compiled | 0 | ${String(decisionMinimum)} | yes |`,
  );
  expect(markdown).toContain("| suite | workspace | inspect | source | 0 | 1 | no |");
});

// Kills: the table hiding how many launches a first-byte figure rests on, or that some first bytes came only after the exit.
test("the markdown shows the first-byte sample count and the post-exit count per row", () => {
  const table = renderMarkdown(
    aggregateTimings(
      [
        line({ action: "inspect", firstByteMs: 3, exitMs: 9 }),
        line({ action: "inspect", postExitFirstByteMs: 12, exitMs: 9 }),
        line({ action: "inspect", postExitFirstByteMs: 14, exitMs: 9 }),
      ].join("\n"),
    ),
  );
  expect(table).toContain(
    "| suite | workspace | inspect | source | 0 | 3 | no | 0.10 | 0.10 | 1.00 | 1.00 | 1 | 3.00 | 3.00 | 2 | 9.00 | 9.00 |",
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
    expect(json).toMatchObject({
      samples: 1,
      decisionMinimum,
      rows: [
        {
          provenance: "suite",
          kind: "workspace",
          action: "pending",
          mode: "source",
          exitCode: 0,
          decision: false,
        },
      ],
    });
    expect(await readFile(join(directory, "out/helper-timings.md"), "utf8")).toContain(
      "| suite | workspace | pending | source | 0 | 1 | no |",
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

function headerCells(markdown: string): string[] {
  const header = markdown.split("\n").find((row) => row.startsWith("| provenance |"));
  if (header === undefined) throw new Error("report has no table header");
  return header
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
}

// Kills: the decision note leaving a report column unexplained, or still describing a column the report no longer writes.
test("the decision note explains every column the report writes", async () => {
  const note = await Bun.file(join(ROOT, "docs/helper-spawn-cost.md")).text();
  const cells = headerCells(renderMarkdown(aggregateTimings(line({ exitMs: 1 }))));
  expect(cells).toHaveLength(17);
  for (const cell of cells) expect(note).toContain(`\`${cell}\``);
  expect(note).not.toContain("| kind | action | mode | count |");
});
