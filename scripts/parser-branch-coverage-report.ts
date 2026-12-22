import type { CoverageMap, CoverageMapData, FileCoverageData } from "istanbul-lib-coverage";

import { createCoverageMap } from "istanbul-lib-coverage";
import { isAbsolute, relative, sep } from "node:path";

import { PARSER_BRANCH_FILES } from "./parser-branch-coverage-targets.js";

export interface ParserBranchFileReport {
  readonly file: string;
  readonly measured: boolean;
  readonly covered: number;
  readonly total: number;
  readonly percent: number | null;
}

export interface ParserBranchReport {
  readonly metric: "istanbul-branch-hits";
  readonly testFiles: number;
  readonly failedTests: readonly string[];
  readonly files: readonly ParserBranchFileReport[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHitRecord(value: unknown): value is Record<string, number> {
  return isRecord(value) && Object.values(value).every(isHit);
}

function isBranchHitRecord(value: unknown): value is Record<string, number[]> {
  return (
    isRecord(value) &&
    Object.values(value).every((hits) => Array.isArray(hits) && hits.every((hit) => isHit(hit)))
  );
}

function isFileCoverageData(value: unknown): value is FileCoverageData {
  return (
    isRecord(value) &&
    typeof value["path"] === "string" &&
    isRecord(value["statementMap"]) &&
    isRecord(value["fnMap"]) &&
    isRecord(value["branchMap"]) &&
    isHitRecord(value["s"]) &&
    isHitRecord(value["f"]) &&
    isBranchHitRecord(value["b"])
  );
}

function isCoverageMapData(value: unknown): value is CoverageMapData {
  return (
    isRecord(value) &&
    Object.keys(value).length > 0 &&
    Object.values(value).every(isFileCoverageData)
  );
}

export function parseCoverageFragment(value: unknown): CoverageMapData {
  if (!isCoverageMapData(value)) {
    throw new Error("coverage fragment is not a valid Istanbul coverage map");
  }
  return value;
}

export function mergeCoverageFragments(fragments: readonly unknown[]): CoverageMap {
  const merged = createCoverageMap();
  for (const fragment of fragments) {
    merged.merge(parseCoverageFragment(fragment));
  }
  return merged;
}

function relativeCoveragePath(root: string, candidate: string): string {
  const path = isAbsolute(candidate) ? relative(root, candidate) : candidate;
  return path.split(sep).join("/");
}

function measuredFile(coverage: CoverageMap, root: string, file: string): ParserBranchFileReport {
  const path = coverage.files().find((candidate) => relativeCoveragePath(root, candidate) === file);
  if (path === undefined) {
    return { file, measured: false, covered: 0, total: 0, percent: null };
  }
  const totals = coverage.fileCoverageFor(path).toSummary().branches;
  return {
    file,
    measured: true,
    covered: totals.covered,
    total: totals.total,
    percent: totals.pct,
  };
}

export function perFileBranchReport(
  coverage: CoverageMap,
  root: string,
  testFiles: number,
  failedTests: readonly string[],
): ParserBranchReport {
  return {
    metric: "istanbul-branch-hits",
    testFiles,
    failedTests: [...failedTests],
    files: PARSER_BRANCH_FILES.map((file) => measuredFile(coverage, root, file)),
  };
}

function markdownRow(file: ParserBranchFileReport): string {
  if (!file.measured || file.percent === null) {
    return `| \`${file.file}\` | — | — | not measured |`;
  }
  return `| \`${file.file}\` | ${String(file.covered)} | ${String(file.total)} | ${file.percent.toFixed(2)}% |`;
}

function failureLines(report: ParserBranchReport): string[] {
  if (report.failedTests.length === 0) {
    return ["Failed test files: none"];
  }
  return ["Failed test files:", ...report.failedTests.map((file) => `- \`${file}\``)];
}

export function renderMarkdownReport(report: ParserBranchReport): string {
  return [
    "# Parser branch coverage",
    "",
    "Metric: Istanbul branch hits after TypeScript type erasure (not line coverage).",
    "Future floors must use this same instrumentation; do not mix these percentages with another tool.",
    "",
    `Test files run: ${String(report.testFiles)}`,
    ...failureLines(report),
    "",
    "| File | Covered branches | Total branches | Branch coverage |",
    "| --- | ---: | ---: | ---: |",
    ...report.files.map((file) => markdownRow(file)),
    "",
  ].join("\n");
}

export function renderJsonReport(report: ParserBranchReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}
