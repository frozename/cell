import type { AcquireRequest } from "@cell/contract";

import { type ClassSample, createClassSelector } from "@cell/sdk";
import { expect, test } from "bun:test";

import { sample, sandboxClass } from "./class-selection-fixtures.js";

type Request = Pick<AcquireRequest, "kind" | "class" | "flavour" | "requirements">;

const LIGHT = { memGiB: 0.5, cpuPct: 20, runS: 5 };

function filled(samples: readonly ClassSample[]): ReturnType<typeof createClassSelector> {
  const selector = createClassSelector();
  for (const item of samples) selector.record("repo-a", item);
  return selector;
}

function times(count: number, item: ClassSample): ClassSample[] {
  return Array.from({ length: count }, () => item);
}

function check(classId: string, requirements: Request["requirements"] = {}): Request {
  return { kind: "check", class: classId, requirements };
}

// Kills: an uncovered fallback that takes the largest class by memory, so a workload whose run
// time no class covers moves off its requested class to one with a shorter timeout.
test("keeps the requested class when no class covers it and none is larger on every axis", () => {
  const classes = [
    sandboxClass("long", { memGiB: 2, cpuPct: 100, timeoutS: 900 }),
    sandboxClass("wide", { memGiB: 16, cpuPct: 400, timeoutS: 300 }),
  ];
  const selector = filled(times(8, sample("long", { memGiB: 1, cpuPct: 50, runS: 800 })));
  expect(selector.select({ workload: "repo-a", request: check("long"), classes })).toEqual({
    classId: "long",
    reason: "uncovered",
  });
});

// Kills: an uncovered fallback that ignores the step-up floor, so after a timeout it lands on
// the largest-memory class, whose timeout is the one that already timed out.
test("stays above the timeout floor when no class covers the run time", () => {
  const classes = [
    sandboxClass("r", { memGiB: 2, cpuPct: 100, timeoutS: 300 }),
    sandboxClass("x", { memGiB: 4, cpuPct: 200, timeoutS: 600 }),
    sandboxClass("y", { memGiB: 16, cpuPct: 400, timeoutS: 600 }),
    sandboxClass("z", { memGiB: 32, cpuPct: 800, timeoutS: 300 }),
  ];
  const slow = sample("y", { memGiB: 1, cpuPct: 50, runS: 800 });
  const timedOut = sample("r", { memGiB: 1, cpuPct: 50, runS: 300 }, { timedOut: true });
  const selector = filled([...times(7, slow), timedOut]);
  expect(selector.select({ workload: "repo-a", request: check("r"), classes })).toEqual({
    classId: "y",
    reason: "uncovered",
  });
});

// Kills: a flavour filter that accepts any subset of the requested class's flavours, so a
// linux request moves to a class whose only flavour runs darwin (the node refuses it).
test("never moves a request with an OS requirement to a class that cannot run that OS", () => {
  const classes = [
    sandboxClass("mixed", {
      memGiB: 6,
      cpuPct: 200,
      timeoutS: 600,
      flavours: ["linux-guest", "darwin-vm"],
    }),
    sandboxClass("tiny-darwin", { memGiB: 1, cpuPct: 50, timeoutS: 60, flavours: ["darwin-vm"] }),
  ];
  const linux = { requirements: { os: "linux" } } as const;
  const selector = filled(times(8, sample("mixed", LIGHT, { request: linux })));
  expect(
    selector.select({ workload: "repo-a", request: check("mixed", { os: "linux" }), classes }),
  ).toEqual({ classId: "mixed", reason: "covered" });
});

// Kills: offering a class with fewer usable flavours, so the node may pick a flavour without the
// required Bun toolchain and refuse with ToolchainMissing.
test("never moves a request without a flavour to a class with fewer usable flavours", () => {
  const classes = [
    sandboxClass("mixed", {
      memGiB: 6,
      cpuPct: 200,
      timeoutS: 600,
      flavours: ["linux-guest", "darwin-vm"],
    }),
    sandboxClass("tiny-guest", { memGiB: 1, cpuPct: 50, timeoutS: 60, flavours: ["linux-guest"] }),
    sandboxClass("small-both", {
      memGiB: 2,
      cpuPct: 100,
      timeoutS: 120,
      flavours: ["darwin-vm", "linux-guest"],
    }),
  ];
  const bun = { requirements: { bun: "1.4.3" } } as const;
  const selector = filled(times(8, sample("mixed", LIGHT, { request: bun })));
  expect(
    selector.select({ workload: "repo-a", request: check("mixed", { bun: "1.4.3" }), classes }),
  ).toEqual({ classId: "small-both", reason: "covered" });
});

// Kills: a window keyed by the workload alone, so measurements taken under one OS or toolchain
// drive the selection for another.
test("keeps separate windows per OS, toolchain and flavour of the same workload", () => {
  const classes = [
    sandboxClass("s", { memGiB: 4, cpuPct: 100, timeoutS: 300 }),
    sandboxClass("l", { memGiB: 8, cpuPct: 400, timeoutS: 900 }),
  ];
  const selector = createClassSelector();
  const linux = { requirements: { os: "linux", bun: "1.4.3" } } as const;
  for (const item of times(8, sample("l", LIGHT, { request: linux }))) {
    selector.record("repo-a", item);
  }
  const select = (request: Request): string =>
    selector.select({ workload: "repo-a", request, classes }).reason;
  expect(select(check("l", { os: "linux", bun: "1.4.3" }))).toBe("covered");
  expect(select(check("l", { os: "darwin", bun: "1.4.3" }))).toBe("insufficient-data");
  expect(select(check("l", { os: "linux", bun: "1.4.2" }))).toBe("insufficient-data");
  expect(select(check("l"))).toBe("insufficient-data");
  expect(select({ ...check("l", { os: "linux", bun: "1.4.3" }), flavour: "linux-container" })).toBe(
    "insufficient-data",
  );
  expect(selector.workloads()).toBe(1);
});
