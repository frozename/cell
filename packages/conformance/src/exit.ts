import type { CheckClass, NodeTimeoutResult, RunnerCase, Verdict } from "@cell/sdk";

import { EXIT_TABLE } from "@cell/contract";

import type { ConformanceViolation } from "./types.js";

export interface ExitRow {
  readonly id: string;
  readonly verify_via: "interpret" | "runner";
  readonly argv_class: CheckClass | "any";
  readonly rc: number | null;
  readonly text: string;
  readonly runner_case?: RunnerCase;
  readonly penumbra_verdict: Verdict;
}
export interface CandidateAdapter {
  interpret(rc: number, stderr: string, checkClass?: CheckClass): Verdict;
  runner(outcome: RunnerCase): Verdict;
  nodeTimeout(
    rc: number,
    stderr: string,
    argv: readonly [string, ...string[]],
    seconds: number,
  ): NodeTimeoutResult;
}
function equalVerdict(actual: Verdict, expected: Verdict): boolean {
  if (actual.ran !== expected.ran) return false;
  return actual.ran && expected.ran
    ? actual.timedOut === expected.timedOut
    : !actual.ran && !expected.ran && actual.reason === expected.reason;
}
/** Replay the contract exit table against an adapter. */
export function checkExitTable(candidate: CandidateAdapter): readonly ConformanceViolation[] {
  const violations: ConformanceViolation[] = [];
  for (const row of EXIT_TABLE as readonly ExitRow[]) {
    const actual =
      row.verify_via === "runner" && row.runner_case !== undefined
        ? candidate.runner(row.runner_case)
        : candidate.interpret(
            row.rc ?? 0,
            row.text,
            row.argv_class === "any" ? undefined : row.argv_class,
          );
    if (!equalVerdict(actual, row.penumbra_verdict))
      violations.push({
        check: `exit.${row.id}`,
        detail: `expected ${JSON.stringify(row.penumbra_verdict)}, received ${JSON.stringify(actual)}`,
      });
  }
  const argv: [string, ...string[]] = ["bun", "test"];
  const marker = "sandbox-exec: bun timed out after 300s\n";
  const trailer = "@@SANDBOX-RC 124 0 0 0@@\n";
  const limit = "@@SANDBOX-OUTPUT-LIMIT@@\n";
  const cases = [
    ["valid", 124, marker + trailer, argv, 300, "timeout"],
    ["non-124", 0, marker + "@@SANDBOX-RC 0 0 0 0@@\n", argv, 300, "transport-error"],
    ["mismatch", 0, marker + trailer, argv, 300, "transport-error"],
    ["no-marker", 124, trailer, argv, 300, "not-timeout"],
    ["no-marker-mismatch", 0, trailer, argv, 300, "transport-error"],
    ["limit", 124, limit + marker + trailer, argv, 300, "timeout"],
    ["limit-no-marker", 124, limit + trailer, argv, 300, "not-timeout"],
    ["limit-after-marker", 124, marker + limit + trailer, argv, 300, "transport-error"],
    ["limit-duplicate", 124, limit + limit + trailer, argv, 300, "transport-error"],
    ["limit-child-after", 124, limit + "child\n" + trailer, argv, 300, "transport-error"],
    ["argv", 124, marker + trailer, ["other"], 300, "transport-error"],
    ["seconds", 124, marker + trailer, argv, 301, "transport-error"],
    [
      "escaping",
      124,

      "sandbox-exec: \\u0062un timed out after 300s\n" + trailer,
      argv,
      300,
      "transport-error",
    ],
    ["lf", 124, marker.trimEnd() + trailer, argv, 300, "transport-error"],
    ["trailer", 124, marker, argv, 300, "transport-error"],
    ["misplaced", 124, marker + "child\n" + trailer, argv, 300, "transport-error"],
    ["duplicate", 124, marker + marker + trailer, argv, 300, "transport-error"],
  ] as const;
  for (const [name, rc, text, command, timeout, expected] of cases) {
    if (candidate.nodeTimeout(rc, text, command, timeout).kind !== expected)
      violations.push({ check: `timeout.${name}`, detail: `expected ${expected}` });
  }
  return violations;
}
