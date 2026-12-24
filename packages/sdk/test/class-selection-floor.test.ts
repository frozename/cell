import type { AcquireRequest, SandboxClass } from "@cell/contract";

import { type ClassSample, createClassSelector } from "@cell/sdk";
import { expect, test } from "bun:test";

import { CLASSES, oom, sample, sandboxClass } from "./class-selection-fixtures.js";

const LIGHT = { memGiB: 0.5, cpuPct: 20, runS: 5 };

function filled(samples: readonly ClassSample[]): ReturnType<typeof createClassSelector> {
  const selector = createClassSelector();
  for (const item of samples) selector.record("repo-a", item);
  return selector;
}

function times(count: number, item: ClassSample): ClassSample[] {
  return Array.from({ length: count }, () => item);
}

function check(classId: string): Pick<AcquireRequest, "kind" | "class" | "requirements"> {
  return { kind: "check", class: classId, requirements: {} };
}

// Kills: an OOM floor that follows the candidate order, so a class with more CPU but the same
// memory counts as above the class that ran out of memory.
test("steps up to more memory after an OOM, not to a same-memory class", () => {
  const classes = [
    sandboxClass("s", { memGiB: 4, cpuPct: 100, timeoutS: 300 }),
    sandboxClass("s-cpu", { memGiB: 4, cpuPct: 200, timeoutS: 300 }),
    sandboxClass("l", { memGiB: 8, cpuPct: 400, timeoutS: 900 }),
  ];
  const selector = filled([...times(25, sample("s", LIGHT)), oom("s", LIGHT)]);
  expect(selector.select({ workload: "repo-a", request: check("s"), classes })).toEqual({
    classId: "l",
    reason: "step-up",
  });
});

// Kills: a timeout floor that follows the candidate order, so a larger-memory class with a
// shorter timeout counts as above the class that timed out.
test("steps up to a longer timeout after a timeout, not to a shorter one", () => {
  const classes = [
    sandboxClass("s", { memGiB: 4, cpuPct: 100, timeoutS: 300 }),
    sandboxClass("m", { memGiB: 6, cpuPct: 200, timeoutS: 120 }),
    sandboxClass("l", { memGiB: 8, cpuPct: 400, timeoutS: 900 }),
  ];
  const timedOut = sample("s", LIGHT, { timedOut: true });
  const selector = filled([...times(25, sample("s", LIGHT)), timedOut]);
  expect(selector.select({ workload: "repo-a", request: check("s"), classes })).toEqual({
    classId: "l",
    reason: "step-up",
  });
});

const BIG: SandboxClass = sandboxClass("big", {
  memGiB: 8,
  cpuPct: 400,
  timeoutS: 900,
  limits: { pids: 4096, outputMaxBytes: 8_388_608, diskGiB: 16, inodes: 100_000 },
  maxTtlS: 900,
  idleTtlS: 600,
});

const TINY = { memGiB: 1, cpuPct: 50, timeoutS: 300, maxTtlS: 900, idleTtlS: 600 } as const;
const TINY_LIMITS = { pids: 4096, outputMaxBytes: 8_388_608, diskGiB: 16, inodes: 100_000 };

// Kills: downsizing to a class whose unmeasured limits are below the requested class's.
test.each([
  ["pids", { limits: { ...TINY_LIMITS, pids: 16 } }],
  ["outputMaxBytes", { limits: { ...TINY_LIMITS, outputMaxBytes: 1024 } }],
  ["diskGiB", { limits: { ...TINY_LIMITS, diskGiB: 1 } }],
  ["inodes", { limits: { ...TINY_LIMITS, inodes: 100 } }],
  ["maxTtlS", { limits: TINY_LIMITS, maxTtlS: 60 }],
  ["idleTtlS", { limits: TINY_LIMITS, idleTtlS: 60 }],
])("never downsizes to a class with a smaller %s", (_limit, override) => {
  const classes = [BIG, sandboxClass("tiny", { ...TINY, ...override })];
  const selector = filled(times(25, sample("big", LIGHT)));
  expect(selector.select({ workload: "repo-a", request: check("big"), classes })).toEqual({
    classId: "big",
    reason: "covered",
  });
});

// Kills: an unmeasured-limits check that drops a candidate equal to the requested class, or
// treats an absent disk budget on the requested class as smaller than a set one.
test("downsizes to a class whose unmeasured limits match the requested class's", () => {
  const unbounded = sandboxClass("big", { memGiB: 8, cpuPct: 400, timeoutS: 900 });
  const classes = [BIG, sandboxClass("tiny", { ...TINY, limits: TINY_LIMITS })];
  const selector = filled(times(25, sample("big", LIGHT)));
  expect(selector.select({ workload: "repo-a", request: check("big"), classes })).toEqual({
    classId: "tiny",
    reason: "covered",
  });
  const withoutDisk = [unbounded, sandboxClass("tiny", { memGiB: 1, cpuPct: 50, timeoutS: 300 })];
  expect(
    selector.select({ workload: "repo-a", request: check("big"), classes: withoutDisk }).classId,
  ).toBe("tiny");
  const diskOnTiny = [
    unbounded,
    sandboxClass("tiny", { memGiB: 1, cpuPct: 50, timeoutS: 300, limits: { diskGiB: 1 } }),
  ];
  expect(
    selector.select({ workload: "repo-a", request: check("big"), classes: diskOnTiny }).classId,
  ).toBe("big");
});

// Kills: requiring a memory and CPU p95 before stepping up, so repeated OOMs on a backend that
// reports no memory peak keep the workload on the class that OOMs.
test("steps up after OOMs whose memory peak is unavailable", () => {
  const blind = oom("check-s", LIGHT);
  const unavailable = { ...blind, trailer: { ...blind.trailer, peakRssKiB: 0 } };
  const selector = filled(times(10, unavailable));
  expect(
    selector.select({ workload: "repo-a", request: check("check-s"), classes: CLASSES }),
  ).toEqual({ classId: "check-m", reason: "step-up" });
});

// Kills: waiting for minSamples before stepping above a class that failed.
test("steps up after a single OOM on the requested class", () => {
  const selector = filled([oom("check-m", LIGHT)]);
  expect(
    selector.select({ workload: "repo-a", request: check("check-m"), classes: CLASSES }),
  ).toEqual({ classId: "check-l", reason: "step-up" });
});

// Kills: a data-less step-up that downsizes from the requested class to just above the floor.
test("keeps the requested class when it is already above a failure without enough data", () => {
  const selector = filled([oom("check-s", LIGHT)]);
  expect(
    selector.select({ workload: "repo-a", request: check("check-l"), classes: CLASSES }),
  ).toEqual({ classId: "check-l", reason: "insufficient-data" });
});
