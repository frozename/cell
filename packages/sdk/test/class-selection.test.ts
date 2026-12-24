import { type ClassSample, createClassSelector } from "@cell/sdk";
import { expect, test } from "bun:test";

import { CLASSES, oom, sample } from "./class-selection-fixtures.js";

type Usage = Readonly<{ memGiB: number; cpuPct: number; runS: number }>;

const SMALL = { memGiB: 1, cpuPct: 50, runS: 10 };
const request = { kind: "check", class: "check-m", requirements: {} } as const;

function filled(
  samples: readonly ClassSample[],
  workload = "repo-a",
): ReturnType<typeof createClassSelector> {
  const selector = createClassSelector();
  for (const item of samples) selector.record(workload, item);
  return selector;
}

function times(count: number, item: ClassSample): ClassSample[] {
  return Array.from({ length: count }, () => item);
}

// Kills: selecting before the window holds enough samples to estimate a p95.
test("keeps the requested class while the window is short of samples", () => {
  const selector = filled(times(4, sample("check-m", SMALL)));
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-m",
    reason: "insufficient-data",
  });
});

// Kills: selecting for a workload from another workload's samples.
test("keeps the requested class for a workload with no samples", () => {
  const selector = filled(times(8, sample("check-m", SMALL)), "repo-b");
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES }).classId).toBe(
    "check-m",
  );
});

// Kills: ordering candidates by offer position instead of by size, or moving across the
// kind, the prepare network policy or the flavours of the requested class.
test("picks the smallest class of the same kind and policy that covers the p95", () => {
  const selector = filled(times(8, sample("check-m", SMALL)));
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-s",
    reason: "covered",
  });
});

// Kills: dropping the headroom factor from the memory, CPU or run-time cover test.
test.each([
  ["memory", { memGiB: 3.5, cpuPct: 50, runS: 10 }],
  ["cpu", { memGiB: 1, cpuPct: 90, runS: 10 }],
  ["run time", { memGiB: 1, cpuPct: 50, runS: 250 }],
])("adds headroom above the %s p95 before testing a class", (_axis, usage) => {
  const selector = filled(times(8, sample("check-m", usage)));
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES }).classId).toBe(
    "check-m",
  );
});

// Kills: using the maximum or the mean instead of the 95th percentile.
test("uses the nearest-rank 95th percentile of the window", () => {
  const big = sample("check-m", { memGiB: 4.5, cpuPct: 50, runS: 10 });
  const selector = filled([...times(19, sample("check-m", SMALL)), big]);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES }).classId).toBe(
    "check-s",
  );
  selector.record("repo-a", big);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES }).classId).toBe(
    "check-m",
  );
});

// Kills: timing a sample by `secs` when the run phase is present.
test("times a sample by its run phase when the trailer carries one", () => {
  const base = sample("check-m", SMALL);
  const slowSecs = { ...base, trailer: { ...base.trailer, secs: 299 } };
  const selector = filled(times(8, slowSecs));
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES }).classId).toBe(
    "check-s",
  );
});

// Kills: ignoring `secs` for a trailer without phases.
test("falls back to secs when the trailer has no phases", () => {
  const base = sample("check-m", SMALL);
  const { rc, cpuS, peakRssKiB } = base.trailer;
  const selector = filled(times(8, { ...base, trailer: { rc, secs: 290, cpuS, peakRssKiB } }));
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES }).classId).toBe(
    "check-m",
  );
});

// Kills: treating an rc 137 exit as a success, or stepping up by fewer than one class.
test("steps above a class that ran out of memory while the failure is in the window", () => {
  const selector = filled([...times(7, sample("check-s", SMALL)), oom("check-s", SMALL)]);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-m",
    reason: "step-up",
  });
});

// Kills: treating a verified node timeout as a success.
test("steps above a class whose exec hit the node timeout", () => {
  const timedOut = sample("check-m", SMALL, { timedOut: true });
  const selector = filled([...times(7, sample("check-m", SMALL)), timedOut]);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES }).classId).toBe(
    "check-l",
  );
});

// Kills: a window that never forgets, so one old failure pins the workload forever.
test("forgets a failure once it leaves the window", () => {
  const selector = createClassSelector({ window: 8 });
  selector.record("repo-a", oom("check-s", SMALL));
  for (const item of times(8, sample("check-s", SMALL))) selector.record("repo-a", item);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES }).classId).toBe(
    "check-s",
  );
});

// Kills: returning no class, or a class above the floor that does not exist, when the
// largest allowed class failed.
test("stays on the largest allowed class when it is the one that failed", () => {
  const selector = filled([...times(7, sample("check-l", SMALL)), oom("check-l", SMALL)]);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-l",
    reason: "uncovered",
  });
});

// Kills: picking a class that does not cover the p95 when none does.
test("picks the largest allowed class when no class covers the p95", () => {
  const selector = filled(times(8, sample("check-l", { memGiB: 1, cpuPct: 50, runS: 800 })));
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-l",
    reason: "uncovered",
  });
});

// Kills: ignoring the caller's allow-list, or dropping the requested class from it.
test("chooses only among the classes the caller allows", () => {
  const selector = filled(times(8, sample("check-m", SMALL)));
  const allowed = ["check-l"];
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES, allowed }).classId).toBe(
    "check-m",
  );
});

// Kills: dropping the flavour filter for an explicit flavour.
test("keeps an explicit flavour's classes only", () => {
  const selector = filled(times(8, sample("check-m", SMALL)));
  const darwin = {
    kind: "check",
    class: "check-m",
    flavour: "darwin-native",
    requirements: {},
  } as const;
  expect(selector.select({ workload: "repo-a", request: darwin, classes: CLASSES }).classId).toBe(
    "check-m",
  );
});

// Kills: selecting from samples when the requested class is not offered.
test("returns an unoffered requested class unchanged", () => {
  const selector = filled(times(8, sample("check-m", SMALL)));
  const unknown = { kind: "check", class: "check-gone", requirements: {} } as const;
  expect(selector.select({ workload: "repo-a", request: unknown, classes: CLASSES })).toEqual({
    classId: "check-gone",
    reason: "requested",
  });
});

// Kills: a selection that depends on the order samples were recorded in.
test("selects the same class for any order of the same window", () => {
  const items = [
    ...times(6, sample("check-s", SMALL)),
    sample("check-m", { memGiB: 3.5, cpuPct: 50, runS: 10 }),
    oom("check-s", SMALL),
  ];
  const forward = filled(items).select({ workload: "repo-a", request, classes: CLASSES });
  const reverse = filled(items.toReversed()).select({
    workload: "repo-a",
    request,
    classes: CLASSES,
  });
  expect(reverse).toEqual(forward);
  expect(forward.classId).toBe("check-m");
});

// Kills: an unbounded workload map.
test("evicts the least recently recorded workload past the cap", () => {
  const selector = createClassSelector({ maxWorkloads: 2 });
  for (const workload of ["a", "b", "a", "c"]) {
    for (const item of times(8, sample("check-m", SMALL))) selector.record(workload, item);
  }
  expect(selector.workloads()).toBe(2);
  expect(selector.select({ workload: "b", request, classes: CLASSES }).reason).toBe(
    "insufficient-data",
  );
  expect(selector.select({ workload: "a", request, classes: CLASSES }).reason).toBe("covered");
});

// Kills: accepting options that make the window unbounded or the headroom shrink the p95.
test.each([
  [{ window: 0 }],
  [{ window: 1025 }],
  [{ window: 1.5 }],
  [{ minSamples: 0 }],
  [{ window: 4, minSamples: 5 }],
  [{ maxWorkloads: 0 }],
  [{ maxWorkloads: 4097 }],
  [{ headroom: 0.9 }],
  [{ headroom: Number.POSITIVE_INFINITY }],
])("rejects selector options %p", (options) => {
  expect(() => createClassSelector(options)).toThrow(RangeError);
});

// Kills: recording a sample whose measurements cannot be compared.
test.each([
  ["secs", { secs: Number.NaN }],
  ["cpuS", { cpuS: -1 }],
  ["peakRssKiB", { peakRssKiB: Number.POSITIVE_INFINITY }],
])("rejects a sample with an invalid %s", (_field, override) => {
  const base = sample("check-m", SMALL);
  const selector = createClassSelector();
  expect(() => {
    selector.record("repo-a", { ...base, trailer: { ...base.trailer, ...override } });
  }).toThrow(TypeError);
});

/** Runs `steps` execs, each on the class chosen before it, using what `usage` says for that class. */
function settle(start: string, steps: number, usage: (classId: string) => Usage): string[] {
  const selector = createClassSelector({ minSamples: 3 });
  const begin = { kind: "check", class: start, requirements: {} } as const;
  const chosen: string[] = [];
  for (let step = 0; step < steps; step += 1) {
    const { classId } = selector.select({ workload: "repo-a", request: begin, classes: CLASSES });
    chosen.push(classId);
    selector.record("repo-a", sample(classId, usage(classId)));
  }
  return chosen;
}

function limitsOf(classId: string): Readonly<{ memGiB: number; cpuPct: number }> {
  const found = CLASSES.find(({ id }) => id === classId);
  return found === undefined ? { memGiB: 0, cpuPct: 0 } : found.limits;
}

// Kills: applying headroom to a CPU measurement the class's own quota capped, which steps a
// saturating workload up every round.
test("keeps a workload that saturates its class's CPU quota on that class", () => {
  const chosen = settle("check-s", 12, (classId) => ({
    memGiB: 1,
    cpuPct: limitsOf(classId).cpuPct,
    runS: 10,
  }));
  expect(chosen).toEqual(Array.from({ length: 12 }, () => "check-s"));
});

// Kills: applying headroom to a memory peak the class's own limit capped (page cache fills it).
test("keeps a workload whose memory peak fills its class with cache on that class", () => {
  const chosen = settle("check-s", 12, (classId) => ({
    memGiB: limitsOf(classId).memGiB * 0.95,
    cpuPct: 50,
    runS: 10,
  }));
  expect(chosen).toEqual(Array.from({ length: 12 }, () => "check-s"));
});

// Kills: reading the trailer's "zero if unavailable" sentinel as a real zero and downsizing.
test.each([
  ["peakRssKiB", { peakRssKiB: 0 }],
  ["cpuS", { cpuS: 0 }],
  ["both", { peakRssKiB: 0, cpuS: 0 }],
])("treats a zero %s as unavailable data rather than tiny use", (_field, override) => {
  const base = sample("check-m", { memGiB: 5, cpuPct: 150, runS: 10 });
  const selector = filled(times(8, { ...base, trailer: { ...base.trailer, ...override } }));
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-m",
    reason: "insufficient-data",
  });
});

// Kills: stepping up after the caller's own SIGKILL, whose rc 137 says nothing about the class.
test("does not step up after an exec the caller cancelled", () => {
  const killed = { ...oom("check-s", SMALL), cancelled: true };
  const selector = filled([...times(7, sample("check-s", SMALL)), killed]);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-s",
    reason: "covered",
  });
});

// Kills: checking the default minSamples against a smaller window the caller set.
test("accepts a window smaller than the default minimum sample count", () => {
  const selector = createClassSelector({ window: 3 });
  for (const item of times(3, sample("check-m", SMALL))) selector.record("repo-a", item);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-s",
    reason: "covered",
  });
});

// Kills: ignoring a failure on a class that is offered but no longer a candidate.
test("keeps the floor of a failed class the allow-list no longer includes", () => {
  const selector = filled([...times(7, sample("check-s", SMALL)), oom("check-s", SMALL)]);
  const large = { kind: "check", class: "check-l", requirements: {} } as const;
  const selection = selector.select({
    workload: "repo-a",
    request: large,
    classes: CLASSES,
    allowed: ["check-m"],
  });
  expect(selection).toEqual({ classId: "check-m", reason: "step-up" });
});

// Kills: dropping the floor of a failed class the node no longer offers.
test("falls back to the requested class when a failed class is no longer offered", () => {
  const selector = filled([...times(7, sample("check-m", SMALL)), oom("check-gone", SMALL)]);
  expect(selector.select({ workload: "repo-a", request, classes: CLASSES })).toEqual({
    classId: "check-m",
    reason: "insufficient-data",
  });
});
