import { type EnvSource, readEnv } from "@cell/executor";

import type { ExecRoot } from "./invocation-cgroup.js";

export type LeafStage = "unit" | "root" | "place" | "kill" | "remove";
/** Whether the leaf was already empty when it was removed, or was killed and proven empty first. */
export type LeafOutcome = "reclaimed" | "killed";

/** Marks a measurement line on stderr, so a harness can pick it out of other output. */
export const LEAF_TIMINGS_PREFIX = "CELL_LEAF_TIMINGS ";

type Clock = () => number;
type Write = (line: string) => void;

interface LeafTimingSources {
  readonly clock?: Clock;
  /** The host's uptime in seconds, on the clock a process's start time is counted from. */
  readonly uptimeS?: () => Promise<number>;
}

// The kernel reports a process's start in USER_HZ ticks, fixed at 100 a second on the hosts cell
// supports, whatever the kernel's own tick rate is.
const TICK_MS = 10;

async function hostUptimeS(): Promise<number> {
  return Number.parseFloat(await Bun.file("/proc/uptime").text());
}

function rounded(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

/**
 * Stage durations of one gated invocation's cgroup leaf. Carries no lease id, exec id, path, PID or
 * workload data.
 */
export class LeafTimer {
  private readonly stagesMs: Partial<Record<LeafStage, number>> = {};
  private held: Promise<number | undefined> = Promise.resolve(undefined);
  private readonly write: Write;
  private readonly clock: Clock;
  private readonly uptimeS: () => Promise<number>;

  constructor(write: Write, sources: Required<LeafTimingSources>) {
    this.write = write;
    this.clock = sources.clock;
    this.uptimeS = sources.uptimeS;
  }

  async time<T>(stage: LeafStage, work: () => Promise<T>): Promise<T> {
    const started = this.clock();
    try {
      return await work();
    } finally {
      this.stagesMs[stage] = rounded(this.clock() - started);
    }
  }

  /**
   * Records the time from the root's start until its placement was verified, which is this call. The
   * gate opens earlier, as soon as the root has moved, so this is an upper bound of the gate's hold
   * and its end can overlap the payload's run. The uptime is read beside the invocation, not awaited
   * by it, and an unreadable one leaves the figure out of the line.
   */
  placed({ startTime }: ExecRoot): void {
    const placedAt = this.clock();
    this.held = this.uptimeS().then(
      (uptimeS) => {
        const heldMs =
          uptimeS * 1000 - (this.clock() - placedAt) - Number.parseInt(startTime, 10) * TICK_MS;
        return Number.isFinite(heldMs) ? rounded(heldMs) : undefined;
      },
      () => undefined,
    );
  }

  /** Writes the line, once the uptime read has settled. */
  emit(outcome: LeafOutcome): void {
    const { unit, root, place, kill, remove } = this.stagesMs;
    void this.held.then((heldMs) => {
      this.write(
        LEAF_TIMINGS_PREFIX +
          JSON.stringify({
            schema: "cell-leaf-timings/v1",
            unitMs: unit,
            rootMs: root,
            placeMs: place,
            heldMs,
            killMs: kill,
            removeMs: remove,
            outcome,
          }),
      );
    });
  }
}

export interface LeafTimings {
  readonly begin: () => LeafTimer;
}

// Looks stderr's writer up for each line: a harness may replace it after the backend was built.
function writeStderr(line: string): void {
  console.error(line);
}

/** Undefined unless CELL_LEAF_TIMINGS is set, so an unmeasured invocation carries no timer. */
export function leafTimingsFromEnv(
  source?: EnvSource,
  write: Write = writeStderr,
  { clock = (): number => performance.now(), uptimeS = hostUptimeS }: LeafTimingSources = {},
): LeafTimings | undefined {
  if (readEnv("CELL_LEAF_TIMINGS", source) === undefined) return undefined;
  return { begin: (): LeafTimer => new LeafTimer(write, { clock, uptimeS }) };
}

/** Runs one stage, timed when the invocation carries a timer and untouched when it does not. */
export function timedLeaf<T>(
  timer: LeafTimer | undefined,
  stage: LeafStage,
  work: () => Promise<T>,
): Promise<T> {
  return timer === undefined ? work() : timer.time(stage, work);
}
