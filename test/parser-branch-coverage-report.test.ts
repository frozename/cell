import type { FileCoverageData, Range } from "istanbul-lib-coverage";

import { expect, test } from "bun:test";

import {
  mergeCoverageFragments,
  parseCoverageFragment,
  perFileBranchReport,
  renderJsonReport,
  renderMarkdownReport,
} from "../scripts/parser-branch-coverage-report.js";
import {
  PARSER_BRANCH_FILES,
  PARSER_BRANCH_FILTER,
} from "../scripts/parser-branch-coverage-targets.js";
import { coverageTestFiles } from "../scripts/parser-branch-coverage.js";
import { ROOT as REPO_ROOT, repoFiles } from "./repo.js";

const ROOT = "/repo";
const TAR_READER = "packages/executor/src/workspace/tar-reader.ts";
const TAR_FIELDS = "packages/executor/src/workspace/tar-fields.ts";
const SYNC = "packages/executor/src/workspace/sync.ts";
const EXIT = "packages/sdk/src/exit.ts";
const RC_TRAILER = "packages/contract/src/rc-trailer.ts";
const JSON_READER = "packages/contract/src/untrusted/json-reader.ts";
const JSON_STRING = "packages/contract/src/untrusted/json-string.ts";
const EXPORT_TAR = "packages/contract/src/untrusted/export-tar.ts";

const RANGE: Range = {
  start: { line: 1, column: 0 },
  end: { line: 1, column: 1 },
};

function coverageFile(path: string, branches: Record<string, number[]>): FileCoverageData {
  const branchMap = Object.fromEntries(
    Object.keys(branches).map((key) => [
      key,
      { loc: RANGE, type: "if", locations: [RANGE, RANGE], line: 1 },
    ]),
  );
  return {
    path,
    statementMap: { "0": RANGE },
    fnMap: {
      "0": { name: "probe", decl: RANGE, loc: RANGE, line: 1 },
    },
    branchMap,
    s: { "0": 1 },
    f: { "0": 1 },
    b: branches,
  };
}

function fragment(file: string, branches: Record<string, number[]>): Record<string, unknown> {
  const path = `${ROOT}/${file}`;
  return { [path]: coverageFile(path, branches) };
}

// Kills: dropping a file that holds a hostile-input parser from the measurement, such as the trailer codec whose parser the SDK exit parser calls or the export tar reader, or measuring a neighboring implementation module.
test("targets exactly the eight files that hold the hostile-input parsers", () => {
  expect([...PARSER_BRANCH_FILES]).toEqual([
    TAR_READER,
    TAR_FIELDS,
    SYNC,
    EXIT,
    RC_TRAILER,
    JSON_READER,
    JSON_STRING,
    EXPORT_TAR,
  ]);
  for (const file of PARSER_BRANCH_FILES) {
    expect(PARSER_BRANCH_FILTER.test(`${ROOT}/${file}`)).toBe(true);
  }
  expect(PARSER_BRANCH_FILTER.test(`${ROOT}/${RC_TRAILER}`)).toBe(true);
  expect(PARSER_BRANCH_FILTER.test(`${ROOT}/packages/executor/src/workspace/sync-input.ts`)).toBe(
    false,
  );
  expect(PARSER_BRANCH_FILTER.test(`${ROOT}/packages/sdk/src/wire.ts`)).toBe(false);
  expect(PARSER_BRANCH_FILTER.test(`${ROOT}/packages/contract/src/markers.ts`)).toBe(false);
  expect(PARSER_BRANCH_FILTER.test(`${ROOT}/packages/contract/src/untrusted/keyed-map.ts`)).toBe(
    false,
  );
  expect(PARSER_BRANCH_FILTER.test(`${ROOT}/packages/contract/src/untrusted/sha256.ts`)).toBe(
    false,
  );
});

// Kills: measuring only executor and SDK tests while conformance, contract and root tests exercise parser branches.
test("measures every portable test file the standard runner discovers", async () => {
  const expected = (await repoFiles("*.test.ts"))
    .filter((file) => !file.startsWith("packages/backends/test/linux-real/"))
    .filter((file) => !file.startsWith("test/linux-real/"));
  const actual = await coverageTestFiles(REPO_ROOT);
  expect(actual).toEqual(expected);
  expect({
    conformanceExit: actual.includes("packages/conformance/test/exit.test.ts"),
    contractTrailer: actual.includes("packages/contract/test/rc-trailer.test.ts"),
    rootHarness: actual.includes("test/e2e-harness.test.ts"),
    sdkExit: actual.includes("packages/sdk/test/exit.test.ts"),
  }).toEqual({
    conformanceExit: true,
    contractTrailer: true,
    rootHarness: true,
    sdkExit: true,
  });
});

// Kills: replacing per-process branch hits instead of adding them, so parallel-arm coverage disappears.
test("merges branch hits for the same branches across test processes", () => {
  const merged = mergeCoverageFragments([
    fragment(TAR_FIELDS, { "0": [1, 0] }),
    fragment(TAR_FIELDS, { "0": [0, 1] }),
  ]);
  const report = perFileBranchReport(merged, ROOT, 2, []);
  const row = report.files.find((file) => file.file === TAR_FIELDS);
  expect({ covered: row?.covered, total: row?.total, percent: row?.percent }).toEqual({
    covered: 2,
    total: 2,
    percent: 100,
  });
});

// Kills: relabelling line or function coverage as branch coverage.
test("reports branch percentages independently of line and function hits", () => {
  const merged = mergeCoverageFragments([fragment(EXIT, { "0": [1, 0], "1": [2, 0] })]);
  const report = perFileBranchReport(merged, ROOT, 1, []);
  const row = report.files.find((file) => file.file === EXIT);
  expect(row).toEqual({ file: EXIT, measured: true, covered: 2, total: 4, percent: 50 });
});

// Kills: treating a parser that never loaded as fully covered.
test("reports an unmeasured parser instead of inventing coverage", () => {
  const merged = mergeCoverageFragments([fragment(TAR_FIELDS, { "0": [1, 1] })]);
  const report = perFileBranchReport(merged, ROOT, 1, []);
  const row = report.files.find((file) => file.file === SYNC);
  expect(row).toEqual({ file: SYNC, measured: false, covered: 0, total: 0, percent: null });
  expect(report.files.map((file) => file.file)).toEqual([...PARSER_BRANCH_FILES]);
});

// Kills: emitting only aggregate coverage, or omitting the metric needed to keep the report honest.
test("renders a per-file Markdown report labelled as branch coverage", () => {
  const merged = mergeCoverageFragments([fragment(TAR_READER, { "0": [1, 0] })]);
  const report = perFileBranchReport(merged, ROOT, 3, ["packages/sdk/test/exit.test.ts"]);
  const markdown = renderMarkdownReport(report);
  expect(markdown).toContain("Metric: Istanbul branch hits after TypeScript type erasure");
  expect(markdown).toContain("Future floors must use this same instrumentation");
  expect(markdown).toContain(`| \`${TAR_READER}\` | 1 | 2 | 50.00% |`);
  expect(markdown).toContain(`| \`${SYNC}\` | — | — | not measured |`);
  expect(markdown).toContain("Test files run: 3");
  expect(markdown).toContain("`packages/sdk/test/exit.test.ts`");
});

// Kills: producing a report a follow-up floor cannot consume without reparsing Markdown.
test("renders machine-readable per-file branch counts", () => {
  const merged = mergeCoverageFragments([fragment(TAR_FIELDS, { "0": [1, 0] })]);
  const report = perFileBranchReport(merged, ROOT, 1, []);
  const parsed: unknown = JSON.parse(renderJsonReport(report));
  expect(parsed).toEqual({
    metric: "istanbul-branch-hits",
    testFiles: 1,
    failedTests: [],
    files: [
      {
        file: TAR_READER,
        measured: false,
        covered: 0,
        total: 0,
        percent: null,
      },
      { file: TAR_FIELDS, measured: true, covered: 1, total: 2, percent: 50 },
      { file: SYNC, measured: false, covered: 0, total: 0, percent: null },
      { file: EXIT, measured: false, covered: 0, total: 0, percent: null },
      { file: RC_TRAILER, measured: false, covered: 0, total: 0, percent: null },
      { file: JSON_READER, measured: false, covered: 0, total: 0, percent: null },
      { file: JSON_STRING, measured: false, covered: 0, total: 0, percent: null },
      { file: EXPORT_TAR, measured: false, covered: 0, total: 0, percent: null },
    ],
  });
});

// Kills: accepting a corrupted fragment and silently manufacturing branch totals.
test("rejects malformed coverage fragments at the file boundary", () => {
  expect(() => parseCoverageFragment({})).toThrow("coverage fragment");
  expect(() =>
    parseCoverageFragment({
      [`${ROOT}/${TAR_FIELDS}`]: {
        path: `${ROOT}/${TAR_FIELDS}`,
        statementMap: {},
        fnMap: {},
        branchMap: {},
        s: {},
        f: {},
        b: { "0": ["yes"] },
      },
    }),
  ).toThrow("coverage fragment");
});
