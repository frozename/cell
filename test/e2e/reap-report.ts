import { type overheadReport, percentile } from "./harness.js";
import {
  type RoundVerb,
  roundVerbs,
  type SequentialLease,
  type SequentialRound,
} from "./sequential.js";

// Report only. Nothing here compares a timing with a bound.
const reportLabel = "report only: no timing threshold applies";
const reapPrefix = "CELL_REAP_TIMINGS ";
const settlePollMs = 50;
/**
 * How long a sample waits for its reap lines. Longer than Podman's wait for the exit file of an
 * exec whose unit was removed (about 5 s), and than the scratch check's own 10 s deadline.
 */
export const reapSettleLimitMs = 12_000;

const scratchOutcomes = ["ok", "failed", "superseded"] as const;
type ScratchOutcome = (typeof scratchOutcomes)[number];

export type ReapTiming = {
  stopMs: number;
  startMs: number;
  scratchMs: number;
  scratchOutcome: ScratchOutcome;
};
type Percentiles = { p50: number; p90: number };
export type ReapStats = {
  n: number;
  stopMs: Percentiles;
  startMs: Percentiles;
  /** Over the proofs that reached a verdict; absent when the lease's release cut every one short. */
  scratchMs?: Percentiles;
  scratchOutcomes: Record<ScratchOutcome, number>;
};

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isScratchOutcome(value: unknown): value is ScratchOutcome {
  return scratchOutcomes.some((outcome) => outcome === value);
}

export function parseReapLine(line: string): ReapTiming | undefined {
  if (!line.startsWith(reapPrefix)) return undefined;
  const parsed: unknown = JSON.parse(line.slice(reapPrefix.length));
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { stopMs, startMs, scratchMs, scratchOutcome } = parsed as Record<string, unknown>;
  if (!isNumber(stopMs) || !isNumber(startMs) || !isNumber(scratchMs)) return undefined;
  if (!isScratchOutcome(scratchOutcome)) return undefined;
  return { stopMs, startMs, scratchMs, scratchOutcome };
}

/** A reap line with the time its reap began, on the capture's clock. */
type CapturedReap = { readonly timing: ReapTiming; readonly beganMs: number };

export type ReapCapture = {
  readonly reaps: CapturedReap[];
  readonly clock: () => number;
  readonly restore: () => void;
};

/**
 * Takes the backend's reap lines off stderr and passes every other line through. A line is written
 * the moment its last stage ends, and the stages run back to back, so the line's arrival less its
 * stage durations is when its reap began, however late the line itself lands.
 */
export function captureReapTimings(
  clock: () => number = (): number => performance.now(),
): ReapCapture {
  const original = console.error;
  const reaps: CapturedReap[] = [];
  console.error = (...args: unknown[]): void => {
    const [first] = args;
    const parsed = typeof first === "string" ? parseReapLine(first) : undefined;
    if (parsed === undefined) original.apply(console, args);
    else {
      const { stopMs, startMs, scratchMs } = parsed;
      reaps.push({ timing: parsed, beganMs: clock() - stopMs - startMs - scratchMs });
    }
  };
  return {
    reaps,
    clock,
    restore: (): void => {
      console.error = original;
    },
  };
}

/**
 * Runs one measured sample and returns the reap lines it caused: those whose reap began while the
 * sample ran. A reap's line is written when its scratch proof settles, which can be after the run
 * returns, so wait up to the settle limit for the expected count. A line that lands while a later
 * sample runs began in this one, so it never counts in that later sample.
 */
export async function withReap<T>(
  capture: ReapCapture,
  expected: number,
  work: () => Promise<T>,
  settleLimitMs = reapSettleLimitMs,
): Promise<{ value: T; reap: readonly ReapTiming[] }> {
  const startedMs = capture.clock();
  const value = await work();
  const endedMs = capture.clock();
  const own = (): ReapTiming[] =>
    capture.reaps
      .filter(({ beganMs }) => beganMs >= startedMs && beganMs <= endedMs)
      .map(({ timing }) => timing);
  for (let waited = 0; own().length < expected && waited < settleLimitMs;) {
    await Bun.sleep(settlePollMs);
    waited += settlePollMs;
  }
  return { value, reap: own().slice(0, expected) };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentiles(values: readonly number[]): Percentiles {
  return { p50: round(percentile(values, 0.5)), p90: round(percentile(values, 0.9)) };
}

export function reapStats(timings: readonly ReapTiming[]): ReapStats | undefined {
  if (timings.length === 0) return undefined;
  // A superseded proof was stopped by its unit's removal; its time says nothing about the check.
  const verdicts = timings.filter(({ scratchOutcome }) => scratchOutcome !== "superseded");
  const count = (outcome: ScratchOutcome): number =>
    timings.filter(({ scratchOutcome }) => scratchOutcome === outcome).length;
  return {
    n: timings.length,
    stopMs: percentiles(timings.map((timing) => timing.stopMs)),
    startMs: percentiles(timings.map((timing) => timing.startMs)),
    ...(verdicts.length === 0
      ? {}
      : { scratchMs: percentiles(verdicts.map((timing) => timing.scratchMs)) }),
    scratchOutcomes: { ok: count("ok"), failed: count("failed"), superseded: count("superseded") },
  };
}

export type SingleExecReport = {
  schema: "cell-e2e-reap-single/v2";
  label: string;
  samples: number;
  execOverheadS: { p50S: number; p90S: number };
  verbsExecP50S: number;
  verbsReleaseP50S: number;
  cellOverheadP50S: number;
  reap?: ReapStats;
};

/** Scenario (a): the existing one-exec-then-release run, with the reap stages beside it. */
export function singleExecReport(
  report: ReturnType<typeof overheadReport>,
  timings: readonly ReapTiming[],
): SingleExecReport {
  const reap = reapStats(timings);
  return {
    schema: "cell-e2e-reap-single/v2",
    label: reportLabel,
    samples: report.samples,
    execOverheadS: { p50S: report.execOverheadS.p50S, p90S: report.execOverheadS.p90S },
    verbsExecP50S: report.verbs["exec"]?.p50S ?? 0,
    verbsReleaseP50S: report.verbs["release"]?.p50S ?? 0,
    cellOverheadP50S: report.cellOverheadP50S,
    ...(reap === undefined ? {} : { reap }),
  };
}

type PositionReport = {
  samples: number;
  execOverheadS: { p50S: number; p90S: number };
  verbsP50S: Partial<Record<RoundVerb, number>>;
};

export type SequentialReport = {
  schema: "cell-e2e-reap-sequential/v2";
  label: string;
  leases: number;
  execsPerLease: number;
  first: PositionReport;
  repeat: PositionReport;
  verbsReleaseP50S: number;
  reap?: ReapStats;
};

function execOverhead({ verbs, childS }: SequentialRound): number {
  if (verbs.exec === undefined || childS === undefined)
    throw new Error("Missing sequential exec measurement");
  return verbs.exec - childS;
}

function positionReport(rounds: readonly SequentialRound[]): PositionReport {
  const verbsP50S: Partial<Record<RoundVerb, number>> = {};
  for (const verb of roundVerbs) {
    const values = rounds.flatMap(({ verbs }) => {
      const value = verbs[verb];
      return value === undefined ? [] : [value];
    });
    if (values.length === rounds.length) verbsP50S[verb] = round(percentile(values, 0.5));
  }
  const overhead = rounds.map(execOverhead);
  return {
    samples: rounds.length,
    execOverheadS: {
      p50S: round(percentile(overhead, 0.5)),
      p90S: round(percentile(overhead, 0.9)),
    },
    verbsP50S,
  };
}

function releaseSeconds({ releaseS }: SequentialLease): number {
  if (releaseS === undefined) throw new Error("Missing sequential release measurement");
  return releaseS;
}

/**
 * Scenario (b): several execs on one lease. The first exec of each lease is reported apart from the
 * repeats, because only a repeat follows a reap of the same unit.
 */
export function sequentialReport(
  leases: readonly SequentialLease[],
  timings: readonly ReapTiming[],
): SequentialReport {
  const execsPerLease = leases[0]?.rounds.length ?? 0;
  if (execsPerLease < 2 || leases.some(({ rounds }) => rounds.length !== execsPerLease))
    throw new Error("Sequential report needs the same two or more execs on every lease");
  const reap = reapStats(timings);
  return {
    schema: "cell-e2e-reap-sequential/v2",
    label: reportLabel,
    leases: leases.length,
    execsPerLease,
    first: positionReport(leases.flatMap(({ rounds }) => rounds.slice(0, 1))),
    repeat: positionReport(leases.flatMap(({ rounds }) => rounds.slice(1))),
    verbsReleaseP50S: round(percentile(leases.map(releaseSeconds), 0.5)),
    ...(reap === undefined ? {} : { reap }),
  };
}
