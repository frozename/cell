import type { CheckClass, RunnerCase, Verdict } from "@cell/sdk";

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
  ): boolean;
}
function equalVerdict(actual: Verdict, expected: Verdict): boolean {
  if (actual.ran !== expected.ran) return false;
  return actual.ran && expected.ran
    ? actual.timedOut === expected.timedOut
    : !actual.ran && !expected.ran && actual.reason === expected.reason;
}
/** Replay the contract exit table provided by the caller against an adapter. */
export function checkExitTable(
  candidate: CandidateAdapter,
  rows: readonly ExitRow[],
): readonly ConformanceViolation[] {
  const violations: ConformanceViolation[] = [];
  for (const row of rows) {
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
  if (!candidate.nodeTimeout(124, "sandbox-exec: bun timed out after 300s\n", argv, 300))
    violations.push({ check: "timeout.valid", detail: "rejected the expected timeout marker" });
  if (candidate.nodeTimeout(124, "sandbox-exec: bun timed out after 301s\n", argv, 300))
    violations.push({ check: "timeout.bytes", detail: "accepted a different timeout marker" });
  if (candidate.nodeTimeout(1, "sandbox-exec: bun timed out after 300s\n", argv, 300))
    violations.push({
      check: "timeout.rc",
      detail: "accepted a timeout marker with the wrong exit code",
    });
  return violations;
}
