import { type EnvSource, readEnv } from "@cell/executor";

export type ReapStage = "stop" | "start" | "scratch";

/** Marks a measurement line on stderr, so a harness can pick it out of other output. */
export const REAP_TIMINGS_PREFIX = "CELL_REAP_TIMINGS ";

type Clock = () => number;
type Write = (line: string) => void;

/** Stage durations of one reap. Carries no lease id, path or workload data. */
export class ReapTimer {
  private markedAt: number;
  private readonly stagesMs: Partial<Record<ReapStage, number>> = {};
  private readonly clock: Clock;
  private readonly write: Write;

  constructor(clock: Clock, write: Write) {
    this.clock = clock;
    this.write = write;
    this.markedAt = clock();
  }

  mark(): void {
    this.markedAt = this.clock();
  }

  lap(stage: ReapStage): void {
    this.stagesMs[stage] = Math.round((this.clock() - this.markedAt) * 1000) / 1000;
  }

  emit(): void {
    this.write(
      REAP_TIMINGS_PREFIX +
        JSON.stringify({
          schema: "cell-reap-timings/v1",
          stopMs: this.stagesMs.stop,
          startMs: this.stagesMs.start,
          scratchMs: this.stagesMs.scratch,
        }),
    );
  }
}

export interface ReapTimings {
  readonly begin: () => ReapTimer;
}

/** Undefined unless CELL_REAP_TIMINGS is set, so an unmeasured reap allocates nothing for it. */
export function reapTimingsFromEnv(
  source?: EnvSource,
  write: Write = console.error,
  clock: Clock = (): number => performance.now(),
): ReapTimings | undefined {
  if (readEnv("CELL_REAP_TIMINGS", source) === undefined) return undefined;
  return { begin: (): ReapTimer => new ReapTimer(clock, write) };
}

/** Settles with the proof's own outcome; records the scratch stage when a timer is present. */
export function timedProof<T>(proof: Promise<T>, timer: ReapTimer | undefined): Promise<T> {
  if (timer === undefined) return proof;
  return proof.then((reason) => {
    timer.lap("scratch");
    timer.emit();
    return reason;
  });
}
