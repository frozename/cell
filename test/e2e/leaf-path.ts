import type { IsolationBackend, IsolationLeaseOptions } from "@cell/executor";

import { runStructuredExec } from "@cell/executor";

import { type Clock, percentile } from "./harness.js";

// Report only. Nothing here compares a timing with a bound.
const reportLabel = "report only: no timing threshold applies";
const leafPrefix = "CELL_LEAF_TIMINGS ";
const settlePollMs = 10;
/** A line is written as the leaf goes, before the exec is over, so this only bounds a missing one. */
const lineSettleLimitMs = 1_000;
/** Lets the new unit's scratch check, about 0.13 s in CI, finish before the measured exec. */
const unitSettleMs = 500;

/**
 * `wholeUnit` is a check exec as it runs today, ended by the whole-unit stop and start. `leaf` is
 * the same command as a terminal exec, placed in its own cgroup leaf and then stopped through it.
 * `leafSurvivor` leaves a process behind, so its stop has something to kill and prove dead.
 */
export const leafModes = ["wholeUnit", "leaf", "leafSurvivor"] as const;
export type LeafMode = (typeof leafModes)[number];
type Command = readonly [string, ...string[]];

export const leafCommands: Record<LeafMode, Command> = {
  wholeUnit: ["/bin/true"],
  leaf: ["/bin/true"],
  leafSurvivor: ["/bin/sh", "-c", "sleep 30 </dev/null >/dev/null 2>&1 &"],
};

const leafOutcomes = ["reclaimed", "killed"] as const;
type LeafOutcome = (typeof leafOutcomes)[number];

export type LeafTiming = {
  unitMs: number;
  rootMs: number;
  placeMs: number;
  /** Absent when the host's uptime could not be read. */
  heldMs?: number;
  /** Absent when the leaf was already empty, so nothing was killed. */
  killMs?: number;
  removeMs: number;
  outcome: LeafOutcome;
};

export type LeafSample = {
  rc: number;
  /** Launch to reported exit, the figure the RC trailer calls secs: the leaf's placement is inside it. */
  childS: number;
  /** Launch until the mode's stop has completed, the whole unit's start after its stop included. */
  responseS: number;
  leaf?: LeafTiming;
};

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function parseLeafLine(line: string): LeafTiming | undefined {
  if (!line.startsWith(leafPrefix)) return undefined;
  const parsed: unknown = JSON.parse(line.slice(leafPrefix.length));
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const fields = parsed as Record<string, unknown>;
  const { unitMs, rootMs, placeMs, heldMs, killMs, removeMs } = fields;
  const outcome = leafOutcomes.find((candidate) => candidate === fields["outcome"]);
  if (outcome === undefined || (outcome === "killed" && !isNumber(killMs))) return undefined;
  if (!isNumber(unitMs) || !isNumber(rootMs) || !isNumber(placeMs) || !isNumber(removeMs))
    return undefined;
  return {
    unitMs,
    rootMs,
    placeMs,
    ...(isNumber(heldMs) ? { heldMs } : {}),
    ...(isNumber(killMs) ? { killMs } : {}),
    removeMs,
    outcome,
  };
}

export type LeafCapture = { readonly timings: LeafTiming[]; readonly restore: () => void };

/** Takes the backend's leaf lines off stderr and passes every other line through. */
export function captureLeafTimings(): LeafCapture {
  const original = console.error;
  const timings: LeafTiming[] = [];
  console.error = (...args: unknown[]): void => {
    const [first] = args;
    const parsed = typeof first === "string" ? parseLeafLine(first) : undefined;
    if (parsed === undefined) original.apply(console, args);
    else timings.push(parsed);
  };
  return {
    timings,
    restore: (): void => {
      console.error = original;
    },
  };
}

type Lease = Pick<IsolationLeaseOptions, "leaseId" | "limits"> & { readonly image?: string };

export type LeafScenario = {
  readonly backend: IsolationBackend;
  readonly capture: LeafCapture;
  /** Whether the backend writes leaf lines, so a sample waits for its own. */
  readonly timed: boolean;
  readonly settleMs?: number;
  readonly clock?: Clock;
};

/**
 * One exec on a lease of its own, then release, as in the single-exec scenario but without the sync
 * and the dependency prepare. The caller, not the executor, stops the leaf after a normal exit: the
 * executor stops a terminal exec only when it did not end by itself, while the deferred reap would
 * stop every one.
 */
export async function leafSample(
  scenario: LeafScenario,
  mode: LeafMode,
  lease: Lease,
  command: Command = leafCommands[mode],
): Promise<LeafSample> {
  const { backend, capture, timed, settleMs = unitSettleMs } = scenario;
  const clock = scenario.clock ?? ((): number => performance.now());
  if (!backend.createLease || !backend.createWorkspace || !backend.removeWorkspaceTree)
    throw new Error("Leaf scenario needs a backend that owns leases and workspaces");
  const kind = mode === "wholeUnit" ? "check" : "terminal";
  const { leaseId, limits } = lease;
  const execId = `${leaseId}-exec`;
  const workspaceRoot = await backend.createWorkspace(leaseId);
  try {
    const unit = await backend.createLease({ ...lease, kind, workspaceRoot });
    try {
      await Bun.sleep(settleMs);
      const seen = capture.timings.length;
      const started = clock();
      const outcome = await runStructuredExec({
        unit,
        kind,
        limits,
        args: {
          execId,
          argv: [...command],
          cwd: ".",
          env: {},
          stdin: null,
          timeoutS: limits.timeoutS,
          outputMaxBytes: limits.outputMaxBytes,
        },
        allowedEnv: new Set(),
        isCredentialValue: () => false,
        signal: new AbortController().signal,
        stdout: () => undefined,
        stderr: () => undefined,
      });
      if (kind === "terminal") await unit.kill(execId);
      const responseS = (clock() - started) / 1000;
      if (!outcome.ok) throw new Error("Leaf scenario exec refused: " + outcome.error.code);
      const { rc, secs } = outcome.result;
      if (timed && kind === "terminal")
        for (
          let waited = 0;
          capture.timings.length === seen && waited < lineSettleLimitMs;
          waited += settlePollMs
        )
          await Bun.sleep(settlePollMs);
      const leaf = capture.timings[seen];
      return { rc, childS: secs, responseS, ...(leaf === undefined ? {} : { leaf }) };
    } finally {
      await unit.cleanup();
    }
  } finally {
    await backend.removeWorkspaceTree(leaseId);
  }
}

export type LeafRound = Record<LeafMode, LeafSample>;

/** One sample of each mode, back to back. Every other round reverses the order. */
export async function leafRound(
  scenario: LeafScenario,
  index: number,
  lease: Omit<Lease, "leaseId">,
): Promise<LeafRound> {
  const order = index % 2 === 0 ? leafModes : leafModes.toReversed();
  const samples: Partial<LeafRound> = {};
  for (const mode of order)
    samples[mode] = await leafSample(scenario, mode, {
      ...lease,
      leaseId: `leaf-path-${mode.toLowerCase()}-${String(index)}`,
    });
  const { wholeUnit, leaf, leafSurvivor } = samples;
  if (!wholeUnit || !leaf || !leafSurvivor) throw new Error("Leaf round missed a mode");
  return { wholeUnit, leaf, leafSurvivor };
}

type Percentiles = { p50: number; p90: number };

function rounded(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentiles(values: readonly number[]): Percentiles {
  return { p50: rounded(percentile(values, 0.5)), p90: rounded(percentile(values, 0.9)) };
}

export type LeafStats = {
  n: number;
  unitMs: Percentiles;
  rootMs: Percentiles;
  placeMs: Percentiles;
  heldMs?: Percentiles;
  killMs?: Percentiles;
  removeMs: Percentiles;
  outcomes: Record<LeafOutcome, number>;
};

export function leafStats(timings: readonly LeafTiming[]): LeafStats | undefined {
  if (timings.length === 0) return undefined;
  const held = timings.flatMap(({ heldMs }) => heldMs ?? []);
  const kill = timings.flatMap(({ killMs }) => killMs ?? []);
  const count = (outcome: LeafOutcome): number =>
    timings.filter((timing) => timing.outcome === outcome).length;
  return {
    n: timings.length,
    unitMs: percentiles(timings.map(({ unitMs }) => unitMs)),
    rootMs: percentiles(timings.map(({ rootMs }) => rootMs)),
    placeMs: percentiles(timings.map(({ placeMs }) => placeMs)),
    ...(held.length === 0 ? {} : { heldMs: percentiles(held) }),
    ...(kill.length === 0 ? {} : { killMs: percentiles(kill) }),
    removeMs: percentiles(timings.map(({ removeMs }) => removeMs)),
    outcomes: { reclaimed: count("reclaimed"), killed: count("killed") },
  };
}

type ModeReport = {
  childS: Percentiles;
  stopS: Percentiles;
  responseS: Percentiles;
  leaf?: LeafStats;
};
/** Differences within each round, so a slow moment of the runner falls on both sides of one. */
type Difference = { childS: Percentiles; responseS: Percentiles };

export type LeafPathReport = {
  schema: "cell-e2e-leaf-path/v1";
  label: string;
  samples: number;
  discarded: number;
  modes: Record<LeafMode, ModeReport>;
  /** Leaf less whole unit: a negative response is what the leaf path would save. */
  leafLessWholeUnit: Record<Exclude<LeafMode, "wholeUnit">, Difference>;
};

function modeReport(samples: readonly LeafSample[]): ModeReport {
  const leaf = leafStats(samples.flatMap(({ leaf }) => leaf ?? []));
  return {
    childS: percentiles(samples.map(({ childS }) => childS)),
    stopS: percentiles(samples.map(({ childS, responseS }) => responseS - childS)),
    responseS: percentiles(samples.map(({ responseS }) => responseS)),
    ...(leaf === undefined ? {} : { leaf }),
  };
}

function difference(rounds: readonly LeafRound[], mode: "leaf" | "leafSurvivor"): Difference {
  const of = (field: "childS" | "responseS"): Percentiles =>
    percentiles(rounds.map((round) => round[mode][field] - round.wholeUnit[field]));
  return { childS: of("childS"), responseS: of("responseS") };
}

export function leafPathReport(rounds: readonly LeafRound[], discarded: number): LeafPathReport {
  const kept = rounds.slice(discarded);
  const of = (mode: LeafMode): ModeReport => modeReport(kept.map((round) => round[mode]));
  return {
    schema: "cell-e2e-leaf-path/v1",
    label: reportLabel,
    samples: kept.length,
    discarded,
    modes: { wholeUnit: of("wholeUnit"), leaf: of("leaf"), leafSurvivor: of("leafSurvivor") },
    leafLessWholeUnit: {
      leaf: difference(kept, "leaf"),
      leafSurvivor: difference(kept, "leafSurvivor"),
    },
  };
}
