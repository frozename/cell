import type { AcquireRequest, RcTrailer, SandboxClass } from "@cell/contract";

/** One finished exec of a workload: the class it ran on, its RC trailer and the timeout verdict. */
export type ClassSample = Readonly<{
  classId: string;
  trailer: RcTrailer;
  /** True only for a node timeout the client verified (sandbox-v1 §4.4). */
  timedOut: boolean;
}>;

export type ClassSelectorOptions = Readonly<{
  /** Samples kept per workload, newest first out. Defaults to 32, at most 1024. */
  window?: number;
  /** Samples a workload needs before its window may move it off the requested class. Defaults to 5. */
  minSamples?: number;
  /** Workloads kept at once; the least recently recorded is dropped. Defaults to 256, at most 4096. */
  maxWorkloads?: number;
  /** Factor applied to each p95 before a class must cover it. Defaults to 1.25, at least 1. */
  headroom?: number;
}>;

export type ClassSelectionInput = Readonly<{
  /** The caller's workload key, for example the kind and repository key. */
  workload: string;
  request: Pick<AcquireRequest, "kind" | "class" | "flavour">;
  /** The node's offered classes (`SandboxOffer.classes`). */
  classes: readonly SandboxClass[];
  /** Class IDs the caller may request. The requested class is always allowed. */
  allowed?: readonly string[];
}>;

export type ClassSelectionReason =
  "requested" | "insufficient-data" | "covered" | "step-up" | "uncovered";

export type ClassSelection = Readonly<{ classId: string; reason: ClassSelectionReason }>;

export type ClassSelector = Readonly<{
  record(workload: string, sample: ClassSample): void;
  select(input: ClassSelectionInput): ClassSelection;
  workloads(): number;
}>;

type Measurement = Readonly<{
  classId: string;
  failed: boolean;
  memKiB: number;
  cpuPct: number;
  runS: number;
}>;

type Need = Readonly<{ memKiB: number; cpuPct: number; runS: number }>;

const KIB_PER_GIB = 1024 * 1024;
/** The child's rc after the kernel's OOM killer (sandbox-v1 §4.4). */
const OOM_RC = 137;

function count(value: number | undefined, fallback: number, max: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > max) {
    throw new RangeError(`Invalid class selector ${name}`);
  }
  return result;
}

function isMeasure(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function measure({ classId, trailer, timedOut }: ClassSample): Measurement {
  const runS = trailer.phases?.run ?? trailer.secs;
  if (![trailer.secs, trailer.cpuS, trailer.peakRssKiB, runS].every(isMeasure)) {
    throw new TypeError("Invalid class selector sample");
  }
  return {
    classId,
    failed: timedOut || trailer.rc === OOM_RC,
    memKiB: trailer.peakRssKiB,
    cpuPct: runS > 0 ? (trailer.cpuS / runS) * 100 : 0,
    runS,
  };
}

/** Nearest-rank 95th percentile: the smallest value at or above 95 % of the window. */
function p95(values: readonly number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
}

function compareClasses(left: SandboxClass, right: SandboxClass): number {
  return (
    left.limits.memGiB - right.limits.memGiB ||
    left.limits.cpuPct - right.limits.cpuPct ||
    left.limits.timeoutS - right.limits.timeoutS ||
    (left.id < right.id ? -1 : Number(left.id > right.id))
  );
}

/**
 * Classes the caller could request in place of `requested` without widening anything: same kind
 * and network policy, no flavour the requested class lacks, and the explicit flavour if any.
 */
function candidates(input: ClassSelectionInput, requested: SandboxClass): SandboxClass[] {
  const { request, classes, allowed } = input;
  return classes
    .filter(
      (item) =>
        item.kind === requested.kind &&
        item.network.runtime === requested.network.runtime &&
        item.network.prepare === requested.network.prepare &&
        item.flavours.every((flavour) => requested.flavours.includes(flavour)) &&
        (request.flavour === undefined || item.flavours.includes(request.flavour)) &&
        (allowed === undefined || item.id === requested.id || allowed.includes(item.id)),
    )
    .toSorted(compareClasses);
}

function covers(item: SandboxClass, need: Need): boolean {
  return (
    need.memKiB <= item.limits.memGiB * KIB_PER_GIB &&
    need.cpuPct <= item.limits.cpuPct &&
    need.runS <= item.limits.timeoutS
  );
}

function choose(
  ordered: readonly SandboxClass[],
  window: readonly Measurement[],
  headroom: number,
): ClassSelection | undefined {
  const floor = window.reduce(
    (highest, { classId, failed }) =>
      failed
        ? Math.max(
            highest,
            ordered.findIndex(({ id }) => id === classId),
          )
        : highest,
    -1,
  );
  const need: Need = {
    memKiB: p95(window.map(({ memKiB }) => memKiB)) * headroom,
    cpuPct: p95(window.map(({ cpuPct }) => cpuPct)) * headroom,
    runS: p95(window.map(({ runS }) => runS)) * headroom,
  };
  const fit = ordered.slice(floor + 1).find((item) => covers(item, need));
  if (fit !== undefined) return { classId: fit.id, reason: floor === -1 ? "covered" : "step-up" };
  const largest = ordered.at(-1);
  return largest === undefined ? undefined : { classId: largest.id, reason: "uncovered" };
}

/**
 * Opt-in, client-side choice of `acquire.class` from a workload's recent execs. Memory is
 * bounded by `window * maxWorkloads` samples; a selection depends only on the window's contents,
 * not on their order or the clock. See ADR 0010.
 */
export function createClassSelector(options: ClassSelectorOptions = {}): ClassSelector {
  const size = count(options.window, 32, 1024, "window");
  const minSamples = count(options.minSamples, 5, size, "minSamples");
  const maxWorkloads = count(options.maxWorkloads, 256, 4096, "maxWorkloads");
  const headroom = options.headroom ?? 1.25;
  if (!Number.isFinite(headroom) || headroom < 1) {
    throw new RangeError("Invalid class selector headroom");
  }
  const windows = new Map<string, Measurement[]>();

  return {
    record(workload, sample): void {
      const measured = measure(sample);
      const window = windows.get(workload) ?? [];
      windows.delete(workload);
      window.push(measured);
      if (window.length > size) window.shift();
      windows.set(workload, window);
      const oldest = windows.keys().next();
      if (windows.size > maxWorkloads && oldest.done !== true) windows.delete(oldest.value);
    },
    select(input): ClassSelection {
      const { request, classes, workload } = input;
      const requested = classes.find(
        ({ id, kind }) => id === request.class && kind === request.kind,
      );
      if (requested === undefined) return { classId: request.class, reason: "requested" };
      const window = windows.get(workload) ?? [];
      if (window.length < minSamples) {
        return { classId: request.class, reason: "insufficient-data" };
      }
      return (
        choose(candidates(input, requested), window, headroom) ?? {
          classId: request.class,
          reason: "requested",
        }
      );
    },
    workloads: (): number => windows.size,
  };
}
