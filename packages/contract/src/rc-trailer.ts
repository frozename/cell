/** The phases of one exec on a node, in order (sandbox-v1 §4.4). */
export const EXEC_PHASES = ["request", "admit", "spawn", "run", "collect", "finish"] as const;

export type ExecPhase = (typeof EXEC_PHASES)[number];

/** Seconds per phase the exec passed through. Diagnostic only, like `cpuS` and `peakRssKiB`. */
export type ExecPhaseTimings = Readonly<Partial<Record<ExecPhase, number>>>;

export type RcTrailer = {
  readonly rc: number;
  readonly secs: number;
  readonly cpuS: number;
  readonly peakRssKiB: number;
  /** Optional, off unless the node's operator enables it; never consulted for an outcome. */
  readonly phases?: ExecPhaseTimings;
};

// Each split stops one field after the longest valid list, so many separators make no long list.
const maxFields = 6;
const prefix = "@@SANDBOX-RC";
const suffix = "@@\n";
const seconds = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 3 });
const uint = /^(?:0|[1-9][0-9]*)$/;

// Intl prints -0 as "-0", which the unsigned grammar rejects; adding 0 turns -0 into 0.
function formatSeconds(value: number): string {
  return seconds.format(value + 0);
}

function formatPhases(phases: ExecPhaseTimings | undefined): string {
  const fields = EXEC_PHASES.flatMap((phase) => {
    const value = phases?.[phase];
    return value === undefined ? [] : [`${phase}=${formatSeconds(value)}`];
  });
  return fields.length === 0 ? "" : ` ${fields.join(",")}`;
}

/** Encode a completion trailer, including its terminating LF. */
export function encodeRcTrailer({ rc, secs, cpuS, peakRssKiB, phases }: RcTrailer): string {
  const fields = `${String(rc)} ${formatSeconds(secs)} ${formatSeconds(cpuS)} ${String(peakRssKiB)}`;
  return `${prefix} ${fields}${formatPhases(phases)}${suffix}`;
}

function validSeconds(value: string): boolean {
  const parts = value.split(".", 3);
  return (
    parts.length <= 2 &&
    uint.test(parts[0] ?? "") &&
    (parts.length === 1 || /^[0-9]{1,3}$/.test(parts[1] ?? ""))
  );
}

// Each phase appears at most once and in EXEC_PHASES order, so one list has one spelling.
function parsePhases(field: string): ExecPhaseTimings | undefined {
  const phases: Partial<Record<ExecPhase, number>> = {};
  let next = 0;
  for (const item of field.split(",", EXEC_PHASES.length + 1)) {
    const [name, value = "", ...rest] = item.split("=", 3);
    const index = EXEC_PHASES.findIndex((phase, at) => at >= next && phase === name);
    const phase = EXEC_PHASES[index];
    if (phase === undefined || rest.length > 0 || !validSeconds(value)) return undefined;
    phases[phase] = Number(value);
    next = index + 1;
  }
  return phases;
}

/** Parse one complete trailer; surrounding stderr and the transport exit are checked by callers. */
export function parseRcTrailer(line: string): RcTrailer | undefined {
  const parts = line.endsWith(suffix)
    ? line.slice(0, -suffix.length).split(" ", maxFields + 1)
    : [];
  const [marker, code = "", elapsed = "", cpu = "", peak = "", timings] = parts;
  const phases = timings === undefined ? undefined : parsePhases(timings);
  if (
    (parts.length !== 5 && (parts.length !== 6 || phases === undefined)) ||
    marker !== prefix ||
    !uint.test(code) ||
    !validSeconds(elapsed) ||
    !validSeconds(cpu) ||
    !uint.test(peak)
  ) {
    return undefined;
  }
  const rc = Number(code);
  const peakRssKiB = Number(peak);
  if (rc > 255 || !Number.isSafeInteger(peakRssKiB)) {
    return undefined;
  }
  // The wire grammar does not bound the integer part of a duration.
  const status = { rc, secs: Number(elapsed), cpuS: Number(cpu), peakRssKiB };
  return phases === undefined ? status : { ...status, phases };
}
