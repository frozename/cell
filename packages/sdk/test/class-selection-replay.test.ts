import type { ClassSelection } from "@cell/sdk";

import { createClassSelector } from "@cell/sdk";
import { expect, test } from "bun:test";

import { CLASSES, oom, sample } from "./class-selection-fixtures.js";

const request = { kind: "check", class: "check-m", requirements: {} } as const;

type Step = Readonly<{ memGiB: number; cpuPct: number; runS: number; oom?: true }>;

/**
 * A simulated trace of one repository's check runs, not captured trailers: light at first, a
 * dependency bump that pushes memory past the small class, one OOM on it, then light runs again.
 */
const TRACE: readonly Step[] = [
  ...Array.from({ length: 6 }, (_, at) => ({ memGiB: 1 + at * 0.1, cpuPct: 60, runS: 40 })),
  { memGiB: 3, cpuPct: 80, runS: 60, oom: true },
  ...Array.from({ length: 4 }, () => ({ memGiB: 3.7, cpuPct: 80, runS: 70 })),
  ...Array.from({ length: 8 }, () => ({ memGiB: 1.2, cpuPct: 60, runS: 40 })),
];

/** Each exec runs on the class the selector chose before it, and its outcome is recorded. */
function replay(window: number): ClassSelection[] {
  const selector = createClassSelector({ window, minSamples: 4 });
  const chosen: ClassSelection[] = [];
  for (const step of TRACE) {
    const selection = selector.select({ workload: "repo-a", request, classes: CLASSES });
    chosen.push(selection);
    const usage = { memGiB: step.memGiB, cpuPct: step.cpuPct, runS: step.runS };
    selector.record(
      "repo-a",
      step.oom === true ? oom(selection.classId, usage) : sample(selection.classId, usage),
    );
  }
  return chosen;
}

// Kills: no step-up after an OOM, a step-up that outlives the window, or a replay whose
// choices depend on anything but the window.
test("replays a simulated metrics trace through warm-up, an OOM step-up and a return to small", () => {
  const chosen = replay(6);
  expect(chosen.map(({ classId }) => classId)).toEqual([
    ...Array.from({ length: 4 }, () => "check-m"),
    ...Array.from({ length: 3 }, () => "check-s"),
    ...Array.from({ length: 10 }, () => "check-m"),
    ...Array.from({ length: 2 }, () => "check-s"),
  ]);
  expect(chosen.map(({ reason }): string => reason)).toEqual([
    ...Array.from({ length: 4 }, () => "insufficient-data"),
    ...Array.from({ length: 3 }, () => "covered"),
    ...Array.from({ length: 6 }, () => "step-up"),
    ...Array.from({ length: 6 }, () => "covered"),
  ]);
  expect(replay(6)).toEqual(chosen);
});

// Kills: a selection that leaves the requested class's kind or network policy.
test("never chooses a class outside the requested class's policy over the replay", () => {
  const allowed = new Set(["check-s", "check-m", "check-l"]);
  for (const window of [4, 6, 8, 32]) {
    for (const { classId } of replay(window)) expect(allowed.has(classId)).toBe(true);
  }
});
