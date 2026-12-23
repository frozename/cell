import type { ExecPhaseMarks } from "@cell/executor";

import { EXEC_PHASES, type ExecPhase, type ExecPhaseTimings } from "@cell/contract";

export type ExecTimingOutcome = "exit" | "timeout" | "error";

/** One exec's phase timings in milliseconds. Diagnostic only, never consulted for an outcome. */
export type ExecTiming = Readonly<{
  leaseId: string;
  outcome: ExecTimingOutcome;
  /** The node's wall time for the exec; the phases partition it. */
  wallMs: number;
  phasesMs: Readonly<Partial<Record<ExecPhase, number>>>;
}>;

export type ExecTimingSink = Readonly<{
  /** Monotonic milliseconds. */
  now: () => number;
  /** Append the phases to the RC trailer (sandbox-v1 §4.4). Only clients that parse them may see them. */
  trailer: boolean;
  /** Receives one record per exec that reached a lease. Failures are swallowed. */
  record: (timing: ExecTiming) => void;
}>;

type Mark = { readonly phase: ExecPhase; readonly at: number };

/**
 * One request's timeline, opened when the node receives it. Only an exec bound to a lease
 * produces a record; any other request is measured and dropped. A clock that fails or runs
 * backwards drops the record rather than the request.
 */
export class ExecTimeline implements ExecPhaseMarks {
  private readonly sink: ExecTimingSink;
  private readonly marks: Mark[] = [];
  private leaseId: string | undefined;
  private broken = false;

  constructor(sink: ExecTimingSink) {
    this.sink = sink;
    this.enter("request");
  }

  /** The request is an exec authorized for this lease. */
  identify(leaseId: string): void {
    this.leaseId = leaseId;
  }

  enter(phase: ExecPhase): void {
    const at = this.read();
    if (at !== undefined) this.marks.push({ phase, at });
  }

  private read(): number | undefined {
    if (this.broken) return undefined;
    try {
      const at = this.sink.now();
      if (Number.isFinite(at) && at >= (this.marks.at(-1)?.at ?? at)) return at;
    } catch {
      // Timings must not change an outcome; a failing clock only loses this record.
    }
    this.broken = true;
    return undefined;
  }

  /** Ends the last phase, records the exec and returns the trailer phases when they are enabled. */
  close(outcome: ExecTimingOutcome): ExecPhaseTimings | undefined {
    const end = this.read();
    const start = this.marks[0]?.at;
    if (this.leaseId === undefined || end === undefined || start === undefined) return undefined;
    const phasesMs: Partial<Record<ExecPhase, number>> = {};
    for (const [index, { phase, at }] of this.marks.entries()) {
      phasesMs[phase] = (phasesMs[phase] ?? 0) + (this.marks[index + 1]?.at ?? end) - at;
    }
    try {
      this.sink.record({ leaseId: this.leaseId, outcome, wallMs: end - start, phasesMs });
    } catch {
      // A failing sink loses the record, never the reply.
    }
    if (!this.sink.trailer) return undefined;
    const phases: Partial<Record<ExecPhase, number>> = {};
    for (const phase of EXEC_PHASES) {
      const ms = phasesMs[phase];
      if (ms !== undefined) phases[phase] = ms / 1000;
    }
    return phases;
  }
}
