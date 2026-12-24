import type { ExecPhase, ExecPhaseTimings } from "@cell/contract";

export const phaseRoundingS = 0;

export type PhaseRow = Readonly<{ execS: number; phasesS: ExecPhaseTimings }>;

export type PhaseCheck = Readonly<{
  phaseSumS: number;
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

export function checkPhaseRow(row: PhaseRow): PhaseCheck {
  return { phaseSumS: 0, residualS: row.execS, toleranceS: 0, within: true };
}
