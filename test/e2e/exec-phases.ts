import { EXEC_PHASES, type ExecPhase, type ExecPhaseTimings } from "@cell/contract";

/** The trailer rounds each phase to the millisecond, so each listed phase may be off by this much. */
export const phaseRoundingS = 0.0005;

export type PhaseRow = Readonly<{ execS: number; phasesS: ExecPhaseTimings }>;

export type PhaseCheck = Readonly<{
  phaseSumS: number;
  /** The client's exec span minus the node's phases: transport and client framing. */
  residualS: number;
  toleranceS: number;
  within: boolean;
}>;

export type PhaseSeries = Readonly<{
  rows: number;
  rowsOutsideTolerance: number;
  phaseSumS: readonly number[];
  execResidualS: readonly number[];
  phases: Readonly<Partial<Record<ExecPhase, readonly number[]>>>;
}>;

// Trailer values have millisecond resolution; whole microseconds keep float noise out of the bound.
function micros(seconds: number): number {
  return Math.round(seconds * 1_000_000);
}

/**
 * The node's phases run inside the client's exec call, so their sum may exceed the client's span
 * only by the trailer rounding. Any positive residual is time outside the node and is reported,
 * not bounded.
 */
export function checkPhaseRow({ execS, phasesS }: PhaseRow): PhaseCheck {
  const listed = EXEC_PHASES.flatMap((phase) => {
    const value = phasesS[phase];
    return value === undefined ? [] : [micros(value)];
  });
  const sum = listed.reduce((total, value) => total + value, 0);
  const tolerance = listed.length * micros(phaseRoundingS);
  const residual = micros(execS) - sum;
  return {
    phaseSumS: sum / 1_000_000,
    residualS: residual / 1_000_000,
    toleranceS: tolerance / 1_000_000,
    within: residual >= -tolerance,
  };
}

/** Per-row checks and per-phase series; a phase's series holds only the rows that passed through it. */
export function phaseSeries(rows: readonly PhaseRow[]): PhaseSeries {
  const phases: Partial<Record<ExecPhase, number[]>> = {};
  const checks = rows.map(checkPhaseRow);
  for (const { phasesS } of rows) {
    for (const phase of EXEC_PHASES) {
      const value = phasesS[phase];
      if (value !== undefined) (phases[phase] ??= []).push(value);
    }
  }
  return {
    rows: rows.length,
    rowsOutsideTolerance: checks.filter((check) => !check.within).length,
    phaseSumS: checks.map((check) => check.phaseSumS),
    execResidualS: checks.map((check) => check.residualS),
    phases,
  };
}

export type PhaseCorpus = Readonly<{
  samples: number;
  execPhases?: Readonly<{
    rows: number;
    rowsOutsideTolerance: number;
    phases: Readonly<Partial<Record<ExecPhase, unknown>>>;
  }>;
}>;

/**
 * Why a timed corpus does not meet the phase acceptance: every warm row carries phases, every
 * row is within the tolerance and a completed exec passes through every phase. Empty when it does.
 */
export function phaseCorpusFailures({ samples, execPhases }: PhaseCorpus): readonly string[] {
  if (execPhases === undefined) return ["no exec phase timings in the corpus"];
  const { rows, rowsOutsideTolerance, phases } = execPhases;
  return [
    ...(rows === samples
      ? []
      : [`${String(rows)} of ${String(samples)} warm rows carry phase timings`]),
    ...(rowsOutsideTolerance === 0
      ? []
      : [`${String(rowsOutsideTolerance)} of ${String(rows)} rows outside the phase tolerance`]),
    ...EXEC_PHASES.filter((phase) => phases[phase] === undefined).map(
      (phase) => `no row passed through phase ${phase}`,
    ),
  ];
}
