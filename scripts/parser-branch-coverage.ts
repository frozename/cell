#!/usr/bin/env bun
// Measures parser branch coverage without changing the ordinary test gate: each
// portable test still runs in its own process, with the instrumentation preload
// writing one fragment that this runner merges into the artifact report.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  mergeCoverageFragments,
  type ParserBranchReport,
  perFileBranchReport,
  renderJsonReport,
  renderMarkdownReport,
} from "./parser-branch-coverage-report.js";
import { portableTestFiles } from "./test-files.js";

// Conformance, node and root tests reach these parsers through their public
// consumers, so a package-only suite understates branch coverage.
export async function coverageTestFiles(root: string): Promise<string[]> {
  return await portableTestFiles(root);
}

// Instrumentation slows the parsers every test drives, so a long test that fits bun's 5000 ms
// default in the ordinary gate can cross it here on a slow runner. Coverage is not a timing gate.
export const COVERAGE_TEST_TIMEOUT_MS = 30_000;

export function coverageTestCommand(root: string, file: string): string[] {
  const preload = join(root, "scripts/parser-branch-coverage-preload.ts");
  return [
    process.execPath,
    `--preload=${preload}`,
    "test",
    `--timeout=${String(COVERAGE_TEST_TIMEOUT_MS)}`,
    `./${file}`,
  ];
}

async function runCoverageTest(root: string, file: string, fragmentPath: string): Promise<number> {
  const proc = Bun.spawn(coverageTestCommand(root, file), {
    cwd: root,
    env: { ...process.env, CELL_PARSER_COVERAGE_OUTPUT: fragmentPath },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await proc.exited;
}

async function readFragment(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return undefined;
  }
  const parsed: unknown = await file.json();
  return parsed;
}

interface Measurement {
  readonly fragments: readonly unknown[];
  readonly failedTests: readonly string[];
}

async function measure(root: string, testFiles: readonly string[]): Promise<Measurement> {
  const fragmentDir = await mkdtemp(join(tmpdir(), "cell-parser-branch-coverage-"));
  try {
    const fragments: unknown[] = [];
    const failedTests: string[] = [];
    for (const [index, file] of testFiles.entries()) {
      const fragmentPath = join(fragmentDir, `${String(index)}.json`);
      const code = await runCoverageTest(root, file, fragmentPath);
      const fragment = await readFragment(fragmentPath);
      if (fragment !== undefined) {
        fragments.push(fragment);
      }
      if (code !== 0) {
        failedTests.push(file);
      }
    }
    return { fragments, failedTests };
  } finally {
    await rm(fragmentDir, { force: true, recursive: true });
  }
}

export async function measureParserBranchCoverage(
  root: string,
  outputDirectory: string,
  selectedTestFiles?: readonly string[],
): Promise<ParserBranchReport> {
  const testFiles = selectedTestFiles ?? (await coverageTestFiles(root));
  if (testFiles.length === 0) {
    throw new Error("no portable test files found");
  }
  const measurement = await measure(root, testFiles);
  const report = perFileBranchReport(
    mergeCoverageFragments(measurement.fragments),
    root,
    testFiles.length,
    measurement.failedTests,
  );
  const output = resolve(outputDirectory);
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "parser-branch-coverage.json"), renderJsonReport(report));
  await writeFile(join(output, "parser-branch-coverage.md"), renderMarkdownReport(report));
  return report;
}

function reportProblems(report: ParserBranchReport): string[] {
  const missing = report.files
    .filter((file) => !file.measured)
    .map((file) => `not measured: ${file.file}`);
  return [...report.failedTests.map((file) => `test failed: ${file}`), ...missing];
}

async function main(): Promise<void> {
  if (process.argv.length !== 3) {
    throw new Error("usage: bun scripts/parser-branch-coverage.ts <output-directory>");
  }
  const output = process.argv[2];
  if (output === undefined) {
    throw new Error("usage: bun scripts/parser-branch-coverage.ts <output-directory>");
  }
  const report = await measureParserBranchCoverage(process.cwd(), output);
  console.error(`parser-branch-coverage: wrote ${output}`);
  const problems = reportProblems(report);
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`parser-branch-coverage: ${problem}`);
    }
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
