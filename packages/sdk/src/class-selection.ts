import { type AcquireRequest, FLAVOUR_OS, type RcTrailer, type SandboxClass } from "@cell/contract";
import { KeyedMap } from "@cell/contract/untrusted";

/** The parts of an acquire request that decide which flavour, OS and toolchain an exec gets. */
export type ClassRequirements = Pick<AcquireRequest, "flavour" | "requirements">;

/** One finished exec of a workload: the class it ran on, its RC trailer and the timeout verdict. */
export type ClassSample = Readonly<{
  classId: string;
  /** The acquire request the exec's lease was granted for; its flavour, OS and Bun key the window. */
  request: ClassRequirements;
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
  /** Samples kept per workload; the oldest is dropped first. Defaults to 32, at most 1024. */
  window?: number;
  /**
   * Samples with available memory and CPU readings a workload needs before its window may move
   * it off the requested class. Defaults to 5, or to `window` when that is smaller; at most `window`.
   */
  minSamples?: number;
  /**
   * Windows kept at once, one per workload, flavour, OS and Bun version; the least recently
   * recorded is dropped. Defaults to 256, at most 4096.
   */
  maxWorkloads?: number;
  /** Factor applied to each p95 before a class must cover it. Defaults to 1.25, at least 1. */
  headroom?: number;
}>;

export type ClassSelectionInput = Readonly<{
  /** The caller's workload key, for example the kind and repository key. */
  workload: string;
  /** The acquire request the selection is for, including its OS and Bun requirements. */
  request: Pick<AcquireRequest, "kind" | "class"> & ClassRequirements;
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

/** How an exec failed on its class: out of memory, or over the class's timeout. */
type Failure = "oom" | "timeout";

type Measurement = Readonly<{
  classId: string;
  failure: Failure | undefined;
  /** Undefined when the trailer reported zero, which the contract uses for "unavailable". */
  memKiB: number | undefined;
  cpuPct: number | undefined;
  runS: number;
}>;

type Need = Readonly<{ memKiB: number; cpuPct: number; runS: number }>;

/**
 * The largest `memGiB` a sample in the window ran out of memory on and the largest `timeoutS`
 * one timed out on; negative infinity on an axis nothing failed on.
 */
type Floor = Readonly<{ memGiB: number; timeoutS: number }>;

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
    failure: timedOut ? "timeout" : trailer.rc === OOM_RC ? "oom" : undefined,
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

/** `value` is at least `floor`, where an absent value is unbounded (a disk budget, an idle TTL). */
function atLeast(value: number | undefined, floor: number | undefined): boolean {
  return (value ?? Number.POSITIVE_INFINITY) >= (floor ?? Number.POSITIVE_INFINITY);
}

/**
 * Every limit the selector does not measure is at least the requested class's, so a smaller
 * class never trades a measured saving for an unrecorded failure (pids, output, disk, TTL).
 */
function keepsUnmeasured(item: SandboxClass, requested: SandboxClass): boolean {
  const { limits } = item;
  const wanted = requested.limits;
  return (
    limits.pids >= wanted.pids &&
    limits.outputMaxBytes >= wanted.outputMaxBytes &&
    atLeast(limits.diskGiB, wanted.diskGiB) &&
    atLeast(limits.inodes, wanted.inodes) &&
    item.maxTtlS >= requested.maxTtlS &&
    atLeast(item.idleTtlS, requested.idleTtlS)
  );
}

/** The window key: the caller's workload plus everything that picks the flavour and toolchain. */
function windowKey(workload: string, { flavour, requirements }: ClassRequirements): string {
  return JSON.stringify([
    workload,
    flavour ?? null,
    requirements.os ?? null,
    requirements.bun ?? null,
  ]);
}

/** The flavours of `item` the node could grant `request`: the explicit flavour, on the required OS. */
function usable(item: SandboxClass, { flavour, requirements }: ClassRequirements): Set<string> {
  return new Set(
    item.flavours.filter(
      (entry) =>
        (flavour === undefined || entry === flavour) &&
        (requirements.os === undefined || FLAVOUR_OS[entry] === requirements.os),
    ),
  );
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((entry) => right.has(entry));
}

/**
 * Classes the caller could request in place of `requested` without widening anything: same kind
 * and network policy, no flavour the requested class lacks, exactly the requested class's usable
 * flavours (so the node grants the same flavour and toolchain), and no unmeasured limit below the
 * requested class's. Empty when the node would refuse the requested class's flavours.
 */
function candidates(input: ClassSelectionInput, requested: SandboxClass): SandboxClass[] {
  const { request, classes, allowed } = input;
  const wanted = usable(requested, request);
  if (wanted.size === 0) return [];
  return classes
    .filter(
      (item) =>
        item.kind === requested.kind &&
        item.network.runtime === requested.network.runtime &&
        item.network.prepare === requested.network.prepare &&
        item.flavours.every((flavour) => requested.flavours.includes(flavour)) &&
        sameSet(usable(item, request), wanted) &&
        (allowed === undefined || item.id === requested.id || allowed.includes(item.id)) &&
        keepsUnmeasured(item, requested),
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
    return [
      item.failure !== undefined ? need : Math.min(need, limitOf(offered.get(item.classId), axis)),
    ];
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

/** The window's failure floor, or null when a failed class is no longer offered, so its size is unknown. */
function failedFloor(
  window: readonly Measurement[],
  offered: ReadonlyMap<string, SandboxClass>,
): Floor | null {
  let memGiB = Number.NEGATIVE_INFINITY;
  let timeoutS = Number.NEGATIVE_INFINITY;
  for (const { classId, failure } of window) {
    if (failure === undefined) continue;
    const item = offered.get(classId);
    if (item === undefined) return null;
    if (failure === "oom") memGiB = Math.max(memGiB, item.limits.memGiB);
    else timeoutS = Math.max(timeoutS, item.limits.timeoutS);
  }
  return { memGiB, timeoutS };
}

/** More memory than any class that ran out of it, and a longer timeout than any that timed out. */
function above(item: SandboxClass, floor: Floor): boolean {
  return item.limits.memGiB > floor.memGiB && item.limits.timeoutS > floor.timeoutS;
}

function raised(floor: Floor): boolean {
  return floor.memGiB > Number.NEGATIVE_INFINITY || floor.timeoutS > Number.NEGATIVE_INFINITY;
}

function noSmaller(item: SandboxClass, requested: SandboxClass): boolean {
  return (
    item.limits.memGiB >= requested.limits.memGiB &&
    item.limits.cpuPct >= requested.limits.cpuPct &&
    item.limits.timeoutS >= requested.limits.timeoutS
  );
}

/**
 * Without a p95, keep the requested class unless it is at or below the failure floor; then take
 * the smallest candidate above the floor that is no smaller than the requested class on any axis.
 */
function withoutData(
  ordered: readonly SandboxClass[],
  requested: SandboxClass,
  floor: Floor,
): ClassSelection {
  const up = above(requested, floor)
    ? undefined
    : ordered.find((item) => above(item, floor) && noSmaller(item, requested));
  return up === undefined
    ? { classId: requested.id, reason: "insufficient-data" }
    : { classId: up.id, reason: "step-up" };
}

/**
 * The smallest candidate above the floor that covers the need. When none does, never a class
 * smaller than the requested class on any axis: the largest such class above the floor, else the
 * largest such class (the requested class itself when no candidate is larger on every axis).
 */
function choose(
  ordered: readonly SandboxClass[],
  requested: SandboxClass,
  floor: Floor,
  need: Need,
): ClassSelection {
  const step = raised(floor);
  const fit = ordered.find((item) => (!step || above(item, floor)) && covers(item, need));
  if (fit !== undefined) return { classId: fit.id, reason: step ? "step-up" : "covered" };
  const larger = ordered.filter((item) => noSmaller(item, requested));
  const largest = larger.findLast((item) => above(item, floor)) ?? larger.at(-1) ?? requested;
  return { classId: largest.id, reason: "uncovered" };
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
      const key = windowKey(workload, sample.request);
      const window = windows.get(key) ?? [];
      windows.delete(key);
      window.push(measured);
      if (window.length > size) window.shift();
      windows.set(key, window);
      const oldest = windows.keys().next();
      if (windows.size > maxWorkloads && oldest.done !== true) windows.delete(oldest.value);
    },
    select(input): ClassSelection {
      const { request, classes, workload } = input;
      const requested = classes.find(
        ({ id, kind }) => id === request.class && kind === request.kind,
      );
      if (requested === undefined) return { classId: request.class, reason: "requested" };
      const window = windows.get(windowKey(workload, request)) ?? [];
      const offered = new KeyedMap(classes.map((item) => [item.id, item] as const));
      const need = needOf(window, offered, headroom, minSamples);
      const floor = failedFloor(window, offered);
      if (floor === null) return { classId: request.class, reason: "insufficient-data" };
      const ordered = candidates(input, requested);
      if (need === undefined) return withoutData(ordered, requested, floor);
      if (ordered.length === 0) return { classId: request.class, reason: "requested" };
      return choose(ordered, requested, floor, need);
    },
    workloads: (): number => windows.size,
  };
}
