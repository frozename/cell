import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { ROOT } from "./repo.js";
import { dryRunProblems } from "./runbook-dry-run.js";

type Cells = readonly string[];

const HEADER = ["Step", "Drill step", "Operator gate", "Verify command", "Evidence", "Rollback"];
const STEP_ONE = "1. **Fence the node.** Stop writers.";
const STEP_TWO = "2. **Corrupt a fixture.** Start it.";
const STEPS = [STEP_ONE, STEP_TWO];
const ROW_ONE: Cells = [
  "1",
  "Fence the node",
  "Operator confirms the node is disposable and already fenced.",
  "`bun test ./test/a.test.ts`",
  "Proves: the fixture refuses new work. Not proven: the real node is fenced.",
  "Operator lifts the fence on the drill node after sign-off.",
];
const ROW_TWO: Cells = [
  "2",
  "Corrupt a fixture",
  "Operator confirms the service is stopped and the copy is disposable.",
  "`bun test ./packages/node/test/b.test.ts`",
  "Proves: startup rejects the fixture. Not proven: the real node rejects it.",
  "Operator discards the corrupted copy and takes a fresh one.",
];
const REAL_HOST = "packages/backends/test/linux-real/c.test.ts";
const KNOWN = new Set(["test/a.test.ts", "packages/node/test/b.test.ts", REAL_HOST]);
const GATE = 2;
const VERIFY = 3;
const EVIDENCE = 4;
const ROLLBACK = 5;

function exists(path: string): boolean {
  return KNOWN.has(path);
}

function row(cells: Cells): string {
  return `| ${cells.join(" | ")} |`;
}

function runbook(
  rows: readonly Cells[],
  steps: readonly string[] = STEPS,
  header: Cells = HEADER,
): string {
  return [
    "# Runbook",
    "",
    "## Drill procedure (disposable state only)",
    "",
    ...steps,
    "",
    "### Dry-run table",
    "",
    row(header),
    row(header.map(() => "---")),
    ...rows.map(row),
    "",
    "## Incident procedure (real state only)",
    "",
    "1. **Fence and fall back.** Route to the previous path.",
    "2. **Copy and verify.** Quarantine the original.",
    "3. **Check integrity.** Use the working copy.",
    "",
  ].join("\n");
}

function withCell(cells: Cells, index: number, value: string): Cells {
  return cells.map((cell, at) => (at === index ? value : cell));
}

function first(index: number, value: string): string {
  return runbook([withCell(ROW_ONE, index, value), ROW_TWO]);
}

function second(index: number, value: string): string {
  return runbook([ROW_ONE, withCell(ROW_TWO, index, value)]);
}

const TWO_COMMANDS = "`bun test ./test/a.test.ts` `bun test ./test/a.test.ts`";
const NOT_PROVEN_MISSING = "Proves: the fixture refuses new work.";
const RENAMED = [STEP_ONE, "2. **Other.**"];
const ROLLBACK_COMMAND = "Operator runs `rm -rf x` on the node.";

const BROKEN_TABLES: readonly (readonly [string, string, string])[] = [
  ["a step without a row", runbook([ROW_ONE]), "1:1"],
  ["a row without a step", runbook([ROW_ONE, ROW_TWO, ["3", "Extra"]]), "1:1"],
  ["rows out of step order", runbook([ROW_TWO, ROW_ONE]), "1:1"],
  ["a row naming another step", second(1, "Other"), "1:1"],
  ["a step renamed in the list", runbook([ROW_ONE, ROW_TWO], RENAMED), "1:1"],
  ["a missing gate", second(GATE, ""), "step 2: gate"],
  ["a gate no operator owns", first(GATE, "Automatic once green."), "step 1: gate"],
  ["a missing verify command", second(VERIFY, ""), "step 2: verify"],
  ["a command outside a code span", first(VERIFY, "bun test ./test/a.test.ts"), "step 1: verify"],
  ["two commands in one cell", first(VERIFY, TWO_COMMANDS), "step 1: verify"],
  ["a chained command", first(VERIFY, "`bun test ./test/a.test.ts; echo`"), "step 1: verify"],
  ["another bun subcommand", first(VERIFY, "`bun run test`"), "step 1: verify"],
  ["a directory, not a file", first(VERIFY, "`bun test ./test`"), "step 1: verify"],
  ["a glob, not a file", first(VERIFY, "`bun test ./test/*.test.ts`"), "step 1: verify"],
  ["a parent path", first(VERIFY, "`bun test ./test/../a.test.ts`"), "step 1: verify"],
  ["the real-host suite", first(VERIFY, `\`bun test ./${REAL_HOST}\``), "real-host"],
  ["a test file that is absent", first(VERIFY, "`bun test ./test/z.test.ts`"), "does not exist"],
  ["evidence without a gap", first(EVIDENCE, NOT_PROVEN_MISSING), "step 1: evidence"],
  ["a missing rollback", second(ROLLBACK, ""), "step 2: rollback"],
  ["a rollback that is a command", first(ROLLBACK, ROLLBACK_COMMAND), "step 1: rollback"],
  ["a row with a cell missing", runbook([ROW_ONE, ROW_TWO.slice(1)]), "expected 6 cells"],
  ["a header without rollback", runbook([ROW_ONE, ROW_TWO], STEPS, HEADER.slice(0, 5)), "header"],
  ["a section without numbered steps", runbook([ROW_ONE, ROW_TWO], []), "no numbered drill"],
];

// Kills: a table that stops being read in full (header, separator or rows skipped), or the incident list being counted as drill steps.
test("a complete table with one row per drill step passes", () => {
  expect(dryRunProblems(runbook([ROW_ONE, ROW_TWO]), exists)).toEqual([]);
});

// Kills: the checker accepting a missing, reordered or renamed step row, a missing or non-operator gate, an absent, unsafe, glob, real-host or nonexistent verify command, vague evidence, or a missing or command-shaped rollback.
test.each(BROKEN_TABLES)("negative control: %s is reported", (_name, markdown, expected) => {
  const problems = dryRunProblems(markdown, exists);
  expect(problems.length).toBeGreaterThan(0);
  expect(problems.join("\n")).toContain(expected);
});

// Kills: the real runbook's table drifting from its numbered drill steps, or naming a gate-less, command-less, rollback-less, unsafe or nonexistent verification.
test("the rollback-and-dr runbook's dry-run table covers every drill step", async () => {
  const markdown = await Bun.file(join(ROOT, "docs/runbooks/rollback-and-dr.md")).text();
  const problems = dryRunProblems(markdown, (path) => existsSync(join(ROOT, path)));
  expect(problems).toEqual([]);
});
