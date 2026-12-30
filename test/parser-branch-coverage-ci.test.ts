import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadSteps, WORKFLOWS } from "../scripts/check-ci.js";
import {
  COVERAGE_TEST_TIMEOUT_MS,
  coverageTestCommand,
  measureParserBranchCoverage,
} from "../scripts/parser-branch-coverage.js";
import { isRecord, ROOT } from "./repo.js";

const WORKFLOW_PATH = ".github/workflows/parser-branch-coverage.yml";
const JOB = "parser-branch-coverage";

async function workflow(): Promise<Record<string, unknown>> {
  const parsed: unknown = Bun.YAML.parse(await Bun.file(join(ROOT, WORKFLOW_PATH)).text());
  if (!isRecord(parsed)) {
    throw new Error("coverage workflow is not an object");
  }
  return parsed;
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function coverageJob(parsed: Record<string, unknown>): Record<string, unknown> {
  const jobs = isRecord(parsed["jobs"]) ? parsed["jobs"] : {};
  const job = jobs[JOB];
  if (!isRecord(job)) {
    throw new Error("coverage workflow has no parser-branch-coverage job object");
  }
  return job;
}

function stepsOf(parsed: Record<string, unknown>): Record<string, unknown>[] {
  return listOf(coverageJob(parsed)["steps"]).filter(isRecord);
}

// Kills: the informational workflow gaining write permissions or losing its pull-request trigger.
test("the coverage workflow is read-only and runs for pull requests and main", async () => {
  const parsed = await workflow();
  expect(parsed["permissions"]).toEqual({ contents: "read" });
  const on = isRecord(parsed["on"]) ? parsed["on"] : {};
  expect(Object.keys(on).sort()).toEqual(["pull_request", "push"]);
  const push = isRecord(on["push"]) ? on["push"] : {};
  expect(push["branches"]).toEqual(["main"]);
});

// Kills: a coverage failure becoming a failing, blocking check conclusion.
test("the coverage job is explicitly non-blocking and separate", async () => {
  const job = coverageJob(await workflow());
  expect(job["runs-on"]).toBe("ubuntu-24.04");
  expect(job["continue-on-error"]).toBe(true);
  expect(job["timeout-minutes"]).toBe(30);
});

// Kills: the job skipping the frozen install, running without the coverage script, or failing to upload on error.
test("the coverage job measures and uploads the report artifact", async () => {
  const steps = stepsOf(await workflow());
  const runs = steps.map((step) => step["run"]).filter((run) => typeof run === "string");
  expect(runs).toEqual([
    "bun install --frozen-lockfile",
    'bun scripts/parser-branch-coverage.ts "$RUNNER_TEMP/parser-branch-coverage"',
  ]);

  const upload = steps.find((step) => {
    const uses = step["uses"];
    return typeof uses === "string" && uses.startsWith("actions/upload-artifact@");
  });
  expect(upload?.["if"]).toBe("always()");
  const options = isRecord(upload?.["with"]) ? upload["with"] : {};
  expect(options).toEqual({
    name: "parser-branch-coverage",
    path: "${{ runner.temp }}/parser-branch-coverage",
    "if-no-files-found": "warn",
  });
});

// Kills: moving measurement into the blocking check job or the local check:ci critical path.
test("coverage stays out of the blocking check job and check:ci", async () => {
  expect(WORKFLOWS).not.toContain(WORKFLOW_PATH);
  const check = await Bun.file(join(ROOT, ".github/workflows/check.yml")).text();
  expect(check).not.toContain("parser-branch-coverage");
  const steps = await loadSteps(ROOT);
  expect(steps.some((step) => step.run.includes("parser-branch-coverage"))).toBe(false);
});

// Kills: running tests without the instrumentation preload or discarding the per-file report writers.
test("the coverage runner wires instrumentation, merging and report output together", async () => {
  const source = await Bun.file(join(ROOT, "scripts/parser-branch-coverage.ts")).text();
  for (const token of [
    "parser-branch-coverage-preload.ts",
    "CELL_PARSER_COVERAGE_OUTPUT",
    "portableTestFiles",
    "mergeCoverageFragments",
    "renderJsonReport",
    "renderMarkdownReport",
  ]) {
    expect({ token, wired: source.includes(token) }).toEqual({ token, wired: true });
  }
});

// Kills: running instrumented tests under bun's 5000 ms default per-test timeout, which slow
// runners cross for the long mutation-detection tests once their parsers are instrumented.
test("the coverage runner gives every instrumented test a wide per-test timeout", () => {
  const preload = join(ROOT, "scripts/parser-branch-coverage-preload.ts");
  expect(coverageTestCommand(ROOT, "test/a.test.ts")).toEqual([
    process.execPath,
    `--preload=${preload}`,
    "test",
    `--timeout=${String(COVERAGE_TEST_TIMEOUT_MS)}`,
    "./test/a.test.ts",
  ]);
  expect(COVERAGE_TEST_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
});

// Kills: a runner that writes report files without loading the instrumentation preload or merging its fragment, or a filter that skips the trailer codec file.
test("measures a fixture test file end to end", async () => {
  const output = await mkdtemp(join(tmpdir(), "cell-parser-coverage-e2e-"));
  try {
    const report = await measureParserBranchCoverage(ROOT, output, [
      "test/parser-branch-coverage.fixture.ts",
    ]);
    const exit = report.files.find((file) => file.file === "packages/sdk/src/exit.ts");
    expect(report.failedTests).toEqual([]);
    expect(report.testFiles).toBe(1);
    expect(exit?.measured).toBe(true);
    expect(exit?.total).toBeGreaterThan(0);
    expect(exit?.covered).toBeGreaterThan(0);
    // The SDK exit parser calls parseRcTrailer; the row counts that whole file, encoder included.
    const trailer = report.files.find(
      (file) => file.file === "packages/contract/src/rc-trailer.ts",
    );
    expect(trailer?.measured).toBe(true);
    expect(trailer?.total).toBeGreaterThan(0);
    expect(trailer?.covered).toBeGreaterThan(0);

    const json: unknown = JSON.parse(
      await Bun.file(join(output, "parser-branch-coverage.json")).text(),
    );
    expect(json).toEqual(report);
    const markdown = await Bun.file(join(output, "parser-branch-coverage.md")).text();
    expect(markdown).toContain("packages/sdk/src/exit.ts");
    expect(markdown).toContain("packages/contract/src/rc-trailer.ts");
  } finally {
    await rm(output, { force: true, recursive: true });
  }
});
