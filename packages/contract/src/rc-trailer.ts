export type RcTrailer = {
  readonly rc: number;
  readonly secs: number;
  readonly cpuS: number;
  readonly peakRssKiB: number;
};

const prefix = "@@SANDBOX-RC";
const seconds = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 3 });
const uint = /^(?:0|[1-9][0-9]*)$/;

// Intl prints -0 as "-0", which the unsigned grammar rejects; adding 0 turns -0 into 0.
function formatSeconds(value: number): string {
  return seconds.format(value + 0);
}

/** Encode a completion trailer, including its terminating LF. */
export function encodeRcTrailer({ rc, secs, cpuS, peakRssKiB }: RcTrailer): string {
  return `${prefix} ${String(rc)} ${formatSeconds(secs)} ${formatSeconds(cpuS)} ${String(peakRssKiB)}@@\n`;
}

function validSeconds(value: string): boolean {
  const parts = value.split(".");
  return (
    parts.length <= 2 &&
    uint.test(parts[0] ?? "") &&
    (parts.length === 1 || /^[0-9]{1,3}$/.test(parts[1] ?? ""))
  );
}

/** Parse one complete trailer; surrounding stderr and the transport exit are checked by callers. */
export function parseRcTrailer(line: string): RcTrailer | undefined {
  const parts = line.split(" ");
  const [marker, code = "", elapsed = "", cpu = "", tail = ""] = parts;
  const peak = tail.slice(0, -3);
  if (
    parts.length !== 5 ||
    marker !== prefix ||
    !uint.test(code) ||
    !validSeconds(elapsed) ||
    !validSeconds(cpu) ||
    !tail.endsWith("@@\n") ||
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
  return { rc, secs: Number(elapsed), cpuS: Number(cpu), peakRssKiB };
}
