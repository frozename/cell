import { EXEC_PHASES, type ExecPhase } from "@cell/contract";

import type { ExecTiming, ExecTimingOutcome } from "../data-plane/exec-timeline.js";

/** Upper bucket bounds in milliseconds, a 1-2-5 series from 1 ms to 500 s. */
const BOUNDS_MS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 20_000, 50_000, 100_000, 200_000,
  500_000,
] as const;

export type NodeTimingHistogram = Readonly<{
  count: number;
  totalMs: number;
  maxMs: number;
  /**
   * `counts[i]` holds durations above `boundsMs[i - 1]` and at most `boundsMs[i]`; the last
   * entry, one past the bounds, holds every longer duration.
   */
  counts: readonly number[];
}>;

export type NodeExecTimings = Readonly<{
  /** Shared by every histogram below. */
  boundsMs: readonly number[];
  /** Execs that reached a lease, by how they ended: an RC trailer, a node timeout or an ERR line. */
  outcomes: Readonly<Record<ExecTimingOutcome, number>>;
  wall: NodeTimingHistogram;
  /** A phase's histogram counts only the execs that passed through it. */
  phases: Readonly<Record<ExecPhase, NodeTimingHistogram>>;
}>;

type Histogram = { count: number; totalMs: number; maxMs: number; counts: number[] };

function emptyHistogram(): Histogram {
  return {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    counts: Array.from({ length: BOUNDS_MS.length + 1 }, () => 0),
  };
}

function observe(histogram: Histogram, ms: number): void {
  const bucket = BOUNDS_MS.findIndex((bound) => ms <= bound);
  const index = bucket === -1 ? BOUNDS_MS.length : bucket;
  histogram.count += 1;
  histogram.totalMs += ms;
  histogram.maxMs = Math.max(histogram.maxMs, ms);
  histogram.counts[index] = (histogram.counts[index] ?? 0) + 1;
}

/** Cumulative, process-local exec timing aggregates, read on demand and never pushed. */
export function createExecObservations(): {
  snapshot(): NodeExecTimings;
  record(timing: ExecTiming): void;
} {
  const outcomes = { exit: 0, timeout: 0, error: 0 };
  const wall = emptyHistogram();
  const phases: Record<ExecPhase, Histogram> = {
    request: emptyHistogram(),
    admit: emptyHistogram(),
    spawn: emptyHistogram(),
    run: emptyHistogram(),
    collect: emptyHistogram(),
    finish: emptyHistogram(),
  };
  return {
    snapshot: (): NodeExecTimings =>
      structuredClone({ boundsMs: [...BOUNDS_MS], outcomes, wall, phases }),
    record({ outcome, wallMs, phasesMs }): void {
      outcomes[outcome] += 1;
      observe(wall, wallMs);
      for (const phase of EXEC_PHASES) {
        const ms = phasesMs[phase];
        if (ms !== undefined) observe(phases[phase], ms);
      }
    },
  };
}
