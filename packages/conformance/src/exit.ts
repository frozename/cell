import type { CheckClass, NodeTimeoutResult, RunnerCase, Verdict } from "@cell/sdk";

import { encodeRcTrailer, EXIT_TABLE, formatTimeoutMarker } from "@cell/contract";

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
function checkTimeoutFrames(candidate: CandidateAdapter): ConformanceViolation[] {
  const violations: ConformanceViolation[] = [];
  const argv: [string, ...string[]] = ["bun", "test"];
  const marker = "sandbox-exec: bun timed out after 300s\n";
  const trailer = encodeRcTrailer({ rc: 124, secs: 0, cpuS: 0, peakRssKiB: 0 });
  const success = encodeRcTrailer({ rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0 });
  const usage = encodeRcTrailer({ rc: 124, secs: 300.125, cpuS: 2, peakRssKiB: 4096 });
  const phased = encodeRcTrailer({
    rc: 124,
    secs: 300.125,
    cpuS: 2,
    peakRssKiB: 4096,
    phases: { request: 0.002, admit: 0, spawn: 0.1, run: 300.025, collect: 0.2, finish: 0 },
  });
  const limit = "@@SANDBOX-OUTPUT-LIMIT@@\n";
  const cases = [
    ["valid", 124, marker + trailer, argv, 300, "timeout"],
    ["non-124", 0, marker + success, argv, 300, "transport-error"],
    ["mismatch", 0, marker + trailer, argv, 300, "transport-error"],
    ["no-marker", 124, trailer, argv, 300, "not-timeout"],
    ["no-marker-mismatch", 0, trailer, argv, 300, "transport-error"],
    ["limit", 124, limit + marker + trailer, argv, 300, "timeout"],
    ["child-before-limit", 124, "child\n" + limit + marker + trailer, argv, 300, "timeout"],
    ["limit-no-marker", 124, limit + trailer, argv, 300, "not-timeout"],
    ["child-before-timeout", 124, "child\n" + marker + trailer, argv, 300, "timeout"],
    // The parser accepts trailing decimal zeros even though the encoder omits them.
    ["limit-rc-zero", 0, limit + "@@SANDBOX-RC 0 1.250 0.5 2048@@\n", argv, 300, "not-timeout"],
    [
      "phases-rc-zero",
      0,
      "@@SANDBOX-RC 0 1.25 0.5 2048 request=0.001,run=1.249@@\n",
      argv,
      300,
      "not-timeout",
    ],
    ["phases-timeout", 124, limit + marker + phased, argv, 300, "timeout"],
    ["escaped-timeout", 124, "\\" + marker + trailer, argv, 300, "not-timeout"],
    ["escaped-protocol", 124, "\\@@SANDBOX-OTHER@@\n" + marker + usage, argv, 300, "timeout"],
    ["unknown-protocol", 124, "@@SANDBOX-OTHER@@\n" + trailer, argv, 300, "transport-error"],
    ["limit-after-marker", 124, marker + limit + trailer, argv, 300, "transport-error"],
    ["limit-duplicate", 124, limit + limit + trailer, argv, 300, "transport-error"],
    ["limit-child-after", 124, limit + "child\n" + trailer, argv, 300, "transport-error"],
    ["argv", 124, marker + trailer, ["other"], 300, "transport-error"],
    ["seconds", 124, marker + trailer, argv, 301, "transport-error"],
    ["trailing-bytes", 124, marker + trailer + "trailing", argv, 300, "transport-error"],
    [
      "zero-padded-value",
      124,
      "sandbox-exec: bun timed out after 0300s\n" + trailer,
      argv,
      300,
      "transport-error",
    ],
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
  for (const [name, text] of [
    ["leading-zero-rc", "@@SANDBOX-RC 0124 0 0 0@@\n"],
    ["leading-zero-rss", "@@SANDBOX-RC 124 0 0 01@@\n"],
    ["leading-zero-seconds", "@@SANDBOX-RC 124 01.2 0 0@@\n"],
    ["overprecision", "@@SANDBOX-RC 124 1.2345 0 0@@\n"],
    ["fractional-rss", "@@SANDBOX-RC 124 0 0 0.1@@\n"],
    ["unsafe-rss", "@@SANDBOX-RC 124 0 0 9007199254740992@@\n"],
    ["extra-space", "@@SANDBOX-RC 124  0 0 0@@\n"],
    ["crlf", "@@SANDBOX-RC 124 0 0 0@@\r\n"],
    ["missing-trailer-lf", "@@SANDBOX-RC 124 0 0 0@@"],
    ["phases-empty", "@@SANDBOX-RC 124 0 0 0 @@\n"],
    ["phases-order", "@@SANDBOX-RC 124 0 0 0 run=0,spawn=0@@\n"],
    ["phases-duplicate", "@@SANDBOX-RC 124 0 0 0 run=0,run=0@@\n"],
    ["phases-unknown", "@@SANDBOX-RC 124 0 0 0 queue=0@@\n"],
    ["phases-overprecision", "@@SANDBOX-RC 124 0 0 0 run=1.2345@@\n"],
    ["phases-extra-field", "@@SANDBOX-RC 124 0 0 0 run=0 finish=0@@\n"],
  ] as const) {
    if (candidate.nodeTimeout(124, marker + text, argv, 300).kind !== "transport-error")
      violations.push({ check: `timeout.${name}`, detail: "expected transport-error" });
  }
  return violations;
}

// Section 4.4: a line starts at the beginning of the text or after LF.
const lineStarts = [
  ["start", ""],
  ["lf", "output\n"],
] as const;
// Line terminators to other tools, JavaScript's multiline patterns among them, but not to the contract.
const midLine = [
  ["cr", "output\r"],
  ["line-separator", "output\u2028"],
  ["paragraph-separator", "output\u2029"],
] as const;

/** A marker counts at the start of a line and nowhere else, whichever character precedes it. */
function checkLineStarts(candidate: CandidateAdapter): ConformanceViolation[] {
  const markers = [
    ["timeout", 124, "sandbox-exec: bun timed out after 5s\n", { ran: true, timedOut: true }],
    [
      "legacy-timeout",
      124,
      "testhost-exec: bun timed out after 5s\n",
      { ran: true, timedOut: true },
    ],
    ["defer", 75, "llamactl sandbox: DEFER ssh\n", { ran: false, reason: "defer:ssh" }],
    ["legacy-defer", 75, "testhost-run: DEFER ssh\n", { ran: false, reason: "defer:ssh" }],
    [
      "legacy-lock",
      75,
      "testhost-run: heavy-job lock /x not acquired within 1s\n",
      { ran: false, reason: "lock_not_acquired" },
    ],
  ] as const;
  const violations: ConformanceViolation[] = [];
  const expectVerdict = (check: string, rc: number, text: string, expected: Verdict): void => {
    const actual = candidate.interpret(rc, text, "test");
    if (!equalVerdict(actual, expected))
      violations.push({
        check,
        detail: `expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
      });
  };
  for (const [name, rc, marker, counted] of markers) {
    const ignored: Verdict = { ran: false, reason: rc === 75 ? "not_run" : "unexpected_exit:124" };
    for (const [place, before] of lineStarts)
      expectVerdict(`line-start.${place}.${name}`, rc, before + marker, counted);
    for (const [place, before] of midLine)
      expectVerdict(`line-start.${place}.${name}`, rc, before + marker, ignored);
  }
  return violations;
}

/** The characters that start no line do not end one either: a marker line may hold them. */
function checkLineText(candidate: CandidateAdapter): ConformanceViolation[] {
  const violations: ConformanceViolation[] = [];
  const trailer = encodeRcTrailer({ rc: 124, secs: 0, cpuS: 0, peakRssKiB: 0 });
  for (const [name, before] of midLine) {
    const argv: [string] = [`${before}command`];
    const marker = `${formatTimeoutMarker(argv, 5)}\n`;
    if (!equalVerdict(candidate.interpret(124, marker, "test"), { ran: true, timedOut: true }))
      violations.push({ check: `line-text.${name}.timeout`, detail: "expected a timeout" });
    if (candidate.nodeTimeout(124, marker + trailer, argv, 5).kind !== "timeout")
      violations.push({ check: `line-text.${name}.node-timeout`, detail: "expected timeout" });
  }
  return violations;
}

/** Replay the contract exit table, the rules for lines and data-plane completion frames against an adapter. */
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
  return [
    ...violations,
    ...checkLineStarts(candidate),
    ...checkLineText(candidate),
    ...checkTimeoutFrames(candidate),
  ];
}
