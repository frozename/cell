const DRILL_HEADING = "## Drill procedure";
const HEADER = ["Step", "Drill step", "Operator gate", "Verify command", "Evidence", "Rollback"];

// One fixture-only test file, named literally. Anything else (another subcommand, a chain, a glob,
// a parent path, the real-host suite) is refused, so a copied command cannot reach a host.
const VERIFY_COMMAND = /^bun test \.\/([\w/-]+\.test\.ts)$/;
const TEST_DIRECTORY = /^(?:test|packages\/[a-z]+\/test)\//;
const GATE = /^Operator confirms \S.{20,}$/;
const EVIDENCE = /^Proves: \S.{10,} Not proven: \S.{10,}$/;

interface DrillStep {
  readonly number: number;
  readonly title: string;
}

function drillSection(markdown: string): string[] {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith(DRILL_HEADING));
  if (start < 0) {
    return [];
  }
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

function drillSteps(section: readonly string[]): DrillStep[] {
  return section.flatMap((line) => {
    const match = /^(\d+)\. \*\*(.+?)\.?\*\*/.exec(line);
    return match === null ? [] : [{ number: Number(match[1]), title: match[2] ?? "" }];
  });
}

function tableRows(section: readonly string[]): string[][] {
  return section
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
}

function verifyProblems(cell: string, exists: (path: string) => boolean): string[] {
  const span = /^`([^`]+)`$/.exec(cell);
  const match = VERIFY_COMMAND.exec(span?.[1] ?? "");
  if (match === null) {
    return ["verify must be one code span of the form `bun test ./<file>.test.ts`"];
  }
  const path = match[1] ?? "";
  if (!TEST_DIRECTORY.test(path)) {
    return ["verify must name a file under test/ or packages/<name>/test/"];
  }
  if (path.includes("linux-real")) {
    return ["verify must not name the real-host suite"];
  }
  return exists(path) ? [] : [`verify names a file that does not exist: ${path}`];
}

function rowProblems(cells: readonly string[], exists: (path: string) => boolean): string[] {
  const [, , gate = "", verify = "", evidence = "", rollback = ""] = cells;
  const problems = verifyProblems(verify, exists);
  if (!GATE.test(gate)) {
    problems.push('gate must start with "Operator confirms" and say what is confirmed');
  }
  if (!EVIDENCE.test(evidence)) {
    problems.push('evidence must state "Proves: ..." and "Not proven: ..."');
  }
  if (rollback.length < 20 || rollback.includes("`")) {
    problems.push("rollback must be prose of an operator action, with no command");
  }
  return problems;
}

/**
 * Problems in the runbook's dry-run table, empty when every numbered drill step has exactly one
 * row with an operator gate, one existing fixture-only verify command, evidence and a rollback.
 * Pure: it never runs a command, so `exists` is the only host access and the caller supplies it.
 */
export function dryRunProblems(markdown: string, exists: (path: string) => boolean): string[] {
  const section = drillSection(markdown);
  const steps = drillSteps(section);
  const [header, , ...rows] = tableRows(section);
  if (steps.length === 0) {
    return ["no numbered drill steps found"];
  }
  if (header?.join("|") !== HEADER.join("|")) {
    return [`dry-run table header must be: ${HEADER.join(" | ")}`];
  }
  const problems: string[] = [];
  const stepKeys = steps.map((step) => `${String(step.number)} ${step.title}`);
  const rowKeys = rows.map((cells) => `${cells[0] ?? ""} ${cells[1] ?? ""}`);
  if (stepKeys.join("\n") !== rowKeys.join("\n")) {
    problems.push(`table rows must match drill steps 1:1 in order; steps: ${stepKeys.join("; ")}`);
  }
  for (const cells of rows) {
    if (cells.length !== HEADER.length) {
      problems.push(`step ${cells[0] ?? "?"}: expected ${String(HEADER.length)} cells`);
      continue;
    }
    for (const problem of rowProblems(cells, exists)) {
      problems.push(`step ${cells[0] ?? "?"}: ${problem}`);
    }
  }
  return problems;
}
