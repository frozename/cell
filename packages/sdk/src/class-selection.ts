import type { AcquireRequest, RcTrailer, SandboxClass } from "@cell/contract";

/** One finished exec of a workload: the class it ran on, its RC trailer and the timeout verdict. */
export type ClassSample = Readonly<{
  classId: string;
  trailer: RcTrailer;
  /** True only for a node timeout the client verified (sandbox-v1 §4.4). */
  timedOut: boolean;
  /**
   * True when the caller signalled or cancelled the exec itself. Its rc (137 after SIGKILL) and
   * its truncated run say nothing about the class, so the sample is checked but not recorded.
   */
  cancelled?: boolean;
}>;

export type ClassSelectorOptions = Readonly<{
  /** Samples kept per workload, newest first out. Defaults to 32, at most 1024. */
  window?: number;
  /**
   * Samples with available memory and CPU readings a workload needs before its window may move
   * it off the requested class. Defaults to 5, or to `window` when that is smaller; at most `window`.
   */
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
  /** Undefined when the trailer reported zero, which the contract uses for "unavailable". */
  memKiB: number | undefined;
  cpuPct: number | undefined;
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
    memKiB: trailer.peakRssKiB > 0 ? trailer.peakRssKiB : undefined,
    cpuPct: trailer.cpuS > 0 && runS > 0 ? (trailer.cpuS / runS) * 100 : undefined,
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

function limitOf(item: SandboxClass | undefined, axis: "memKiB" | "cpuPct"): number {
  if (item === undefined) return Number.POSITIVE_INFINITY;
  return axis === "memKiB" ? item.limits.memGiB * KIB_PER_GIB : item.limits.cpuPct;
}

/**
 * Each available reading on `axis` times headroom. A successful exec's reading is capped at the
 * limit of the class it ran on: the class throttled its CPU and its cache filled the memory
 * limit, and the exec still succeeded there, so that class is enough on this axis.
 */
function needs(
  window: readonly Measurement[],
  offered: ReadonlyMap<string, SandboxClass>,
  axis: "memKiB" | "cpuPct",
  headroom: number,
): number[] {
  return window.flatMap((item) => {
    const value = item[axis];
    if (value === undefined) return [];
    const need = value * headroom;
    return [item.failed ? need : Math.min(need, limitOf(offered.get(item.classId), axis))];
  });
}

/** The window's p95 need, or undefined when either reading is available in too few samples. */
function needOf(
  window: readonly Measurement[],
  offered: ReadonlyMap<string, SandboxClass>,
  headroom: number,
  minSamples: number,
): Need | undefined {
  const memKiB = needs(window, offered, "memKiB", headroom);
  const cpuPct = needs(window, offered, "cpuPct", headroom);
  if (memKiB.length < minSamples || cpuPct.length < minSamples) return undefined;
  return {
    memKiB: p95(memKiB),
    cpuPct: p95(cpuPct),
    runS: p95(window.map(({ runS }) => runS)) * headroom,
  };
}

/**
 * The largest class a sample in the window failed on, whether or not it is still a candidate;
 * null when a failed class is no longer offered, so its size is unknown.
 */
function failedFloor(
  window: readonly Measurement[],
  offered: ReadonlyMap<string, SandboxClass>,
): SandboxClass | undefined | null {
  let floor: SandboxClass | undefined;
  for (const { classId, failed } of window) {
    if (!failed) continue;
    const item = offered.get(classId);
    if (item === undefined) return null;
    if (floor === undefined || compareClasses(item, floor) > 0) floor = item;
  }
  return floor;
}

function choose(
  ordered: readonly SandboxClass[],
  floor: SandboxClass | undefined,
  need: Need,
): ClassSelection | undefined {
  const above =
    floor === undefined ? ordered : ordered.filter((item) => compareClasses(item, floor) > 0);
  const fit = above.find((item) => covers(item, need));
  if (fit !== undefined)
    return { classId: fit.id, reason: floor === undefined ? "covered" : "step-up" };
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
  const minSamples = count(options.minSamples, Math.min(5, size), size, "minSamples");
  const maxWorkloads = count(options.maxWorkloads, 256, 4096, "maxWorkloads");
  const headroom = options.headroom ?? 1.25;
  if (!Number.isFinite(headroom) || headroom < 1) {
    throw new RangeError("Invalid class selector headroom");
  }
  const windows = new Map<string, Measurement[]>();

  return {
    record(workload, sample): void {
      const measured = measure(sample);
      if (sample.cancelled === true) return;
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
      const offered = new Map(classes.map((item) => [item.id, item]));
      const need = needOf(window, offered, headroom, minSamples);
      const floor = failedFloor(window, offered);
      if (need === undefined || floor === null) {
        return { classId: request.class, reason: "insufficient-data" };
      }
      return (
        choose(candidates(input, requested), floor, need) ?? {
          classId: request.class,
          reason: "requested",
        }
      );
    },
    workloads: (): number => windows.size,
  };
}
