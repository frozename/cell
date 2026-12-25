import type { IsolationBackend, IsolationUnit } from "@cell/executor";

import { expect, test } from "bun:test";
import { join } from "node:path";

import { fakeBackend } from "./e2e/fake-backend.js";
import {
  captureLeafTimings,
  type LeafCapture,
  type LeafMode,
  leafPathReport,
  type LeafRound,
  leafRound,
  type LeafSample,
  leafSample,
  leafStats,
  type LeafTiming,
  parseLeafLine,
} from "./e2e/leaf-path.js";
import { isRecord, ROOT } from "./repo.js";

const limits = { memGiB: 2, cpuPct: 200, pids: 256, timeoutS: 120, outputMaxBytes: 1_048_576 };
const removed: LeafTiming = {
  unitMs: 1,
  rootMs: 2,
  placeMs: 3,
  heldMs: 4,
  removeMs: 6,
  outcome: "reclaimed",
};
const killed: LeafTiming = { ...removed, killMs: 5, outcome: "killed" };

function line(timing: object): string {
  return "CELL_LEAF_TIMINGS " + JSON.stringify({ schema: "cell-leaf-timings/v1", ...timing });
}

// Kills: taking an unrelated stderr line, a line with a missing stage or an unknown outcome, or a
// kill without its duration, for a leaf measurement; or swallowing other stderr.
test("only complete leaf lines parse, and the capture lets other stderr through", () => {
  expect(parseLeafLine(line(removed))).toEqual(removed);
  expect(parseLeafLine(line(killed))).toEqual(killed);
  const { heldMs, ...unheld } = removed;
  expect(heldMs).toBe(4);
  expect(parseLeafLine(line(unheld))).toEqual(unheld);
  expect(parseLeafLine("something else")).toBeUndefined();
  expect(parseLeafLine("CELL_LEAF_TIMINGS null")).toBeUndefined();
  for (const stage of ["unitMs", "rootMs", "placeMs", "removeMs"])
    expect(parseLeafLine(line({ ...removed, [stage]: undefined }))).toBeUndefined();
  expect(parseLeafLine(line({ ...removed, outcome: "maybe" }))).toBeUndefined();
  expect(parseLeafLine(line({ ...killed, killMs: undefined }))).toBeUndefined();

  const original = console.error;
  const passed: unknown[] = [];
  console.error = (...args: unknown[]): void => {
    passed.push(...args);
  };
  const capture = captureLeafTimings();
  try {
    console.error(line(killed));
    console.error("other");
    expect(capture.timings).toEqual([killed]);
    expect(passed).toEqual(["other"]);
  } finally {
    capture.restore();
    console.error = original;
  }
});

/** What a stderr writer installed after the backend was built receives from one terminal exec. */
async function lateWriterLines(value: string): Promise<string[]> {
  const child = Bun.spawn(
    [process.execPath, join(ROOT, "packages/backends/test/linux/leaf-timings-child.ts")],
    { env: { ...process.env, CELL_LEAF_TIMINGS: value }, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const lines: unknown = JSON.parse(stdout);
  return Array.isArray(lines) ? lines.map(String) : [];
}

// Kills: a backend that binds stderr when it is built, so a capture installed later misses its
// lines; one that does not read CELL_LEAF_TIMINGS by itself, or times while it is unset; or a line
// the backend writes that the scenario does not parse.
test("the capture takes the line of a backend that read the variable itself", async () => {
  expect(await lateWriterLines("")).toEqual([]);
  const lines = await lateWriterLines("1");
  expect(lines).toHaveLength(1);
  const capture = captureLeafTimings();
  try {
    for (const written of lines) console.error(written);
    expect(capture.timings).toMatchObject([{ outcome: "reclaimed" }]);
  } finally {
    capture.restore();
  }
}, 60_000);

/** The fake backend, recording what each lease was and which stops the caller asked for. */
function recordedBackend(onKill: () => void): {
  readonly backend: IsolationBackend;
  readonly log: string[];
  readonly workspaces: Set<string>;
} {
  const { backend, workspaces } = fakeBackend();
  const log: string[] = [];
  return {
    log,
    workspaces,
    backend: {
      ...backend,
      async createLease(options): Promise<IsolationUnit> {
        log.push(`create ${options.kind}`);
        const unit = await backend.createLease?.(options);
        if (unit === undefined) throw new Error("no lease");
        return {
          ...unit,
          kill: async (execId): Promise<void> => {
            log.push(execId === undefined ? "kill unit" : "kill exec");
            onKill();
            await unit.kill(execId);
          },
          cleanup: async (): Promise<void> => {
            log.push("cleanup");
            await unit.cleanup();
          },
        };
      },
    },
  };
}

function emptyCapture(): LeafCapture {
  return { timings: [], restore: () => undefined };
}

// Kills: a leaf sample that never stops its exec, or one that stops the whole unit; a stop or a
// release counted on the wrong side of the response; or a workspace left behind.
test("a sample ends with its mode's stop, and its response spans that stop", async () => {
  let now = 0;
  const capture = emptyCapture();
  const { backend, log, workspaces } = recordedBackend(() => {
    now += 250;
  });
  const scenario = { backend, capture, timed: false, settleMs: 0, clock: (): number => now };
  const whole = await leafSample(scenario, "wholeUnit", { leaseId: "one", limits });
  expect(log.splice(0)).toEqual(["create check", "kill unit", "cleanup"]);
  const leaf = await leafSample(scenario, "leaf", { leaseId: "two", limits });
  expect(log).toEqual(["create terminal", "kill exec", "cleanup"]);
  for (const sample of [whole, leaf]) {
    expect(sample).toMatchObject({ rc: 0, responseS: 0.25 });
    expect(sample.leaf).toBeUndefined();
  }
  expect([...workspaces]).toEqual([]);
});

// Kills: a sample that takes an earlier sample's line, or returns before its own line lands.
test("a timed leaf sample waits for its own line", async () => {
  const capture = emptyCapture();
  capture.timings.push(removed);
  const { backend } = recordedBackend(() => {
    setTimeout(() => capture.timings.push(killed), 30);
  });
  const scenario = { backend, capture, timed: true, settleMs: 0 };
  const sample = await leafSample(scenario, "leaf", { leaseId: "late", limits });
  expect(sample.leaf).toEqual(killed);
});

// Kills: a round that always measures the modes in one order, so a drift of the runner always
// falls on the same one, or that shares a lease between two of them.
test("a round measures every mode and every other round reverses the order", async () => {
  const { backend, log } = recordedBackend(() => undefined);
  const leases: string[] = [];
  const scenario = {
    backend: {
      ...backend,
      createWorkspace: async (id: string): Promise<string> => {
        leases.push(id);
        return (await backend.createWorkspace?.(id)) ?? "";
      },
    },
    capture: emptyCapture(),
    timed: false,
    settleMs: 0,
  };
  const round = await leafRound(scenario, 0, { limits });
  expect(Object.keys(round)).toEqual(["wholeUnit", "leaf", "leafSurvivor"]);
  await leafRound(scenario, 1, { limits });
  const created = log.filter((entry) => entry.startsWith("create"));
  expect(created).toEqual([
    "create check",
    "create terminal",
    "create terminal",
    "create terminal",
    "create terminal",
    "create check",
  ]);
  expect(new Set(leases).size).toBe(6);
});

// Kills: a stage summarised from another stage's values, a missing hold or kill read as zero, or
// uncounted outcomes.
test("leaf stats are per-stage percentiles over the lines that carry the stage", () => {
  expect(leafStats([])).toBeUndefined();
  const { heldMs, ...unheld } = removed;
  expect(heldMs).toBe(4);
  expect(leafStats([unheld])).not.toHaveProperty("heldMs");
  expect(leafStats([unheld])).not.toHaveProperty("killMs");
  expect(leafStats([unheld, killed])).toEqual({
    n: 2,
    unitMs: { p50: 1, p90: 1 },
    rootMs: { p50: 2, p90: 2 },
    placeMs: { p50: 3, p90: 3 },
    heldMs: { p50: 4, p90: 4 },
    killMs: { p50: 5, p90: 5 },
    removeMs: { p50: 6, p90: 6 },
    outcomes: { reclaimed: 1, killed: 1 },
  });
});

function sample(childS: number, responseS: number, leaf?: LeafTiming): LeafSample {
  return { rc: 0, childS, responseS, ...(leaf === undefined ? {} : { leaf }) };
}

// Kills: differences of medians in place of the median difference within a round, a difference with
// its sign turned, discarded rounds left in, or leaf stages attributed to the whole-unit mode.
test("the report compares the modes within each kept round", () => {
  const round = (wholeS: number, leafS: number): LeafRound => ({
    wholeUnit: sample(0.1, wholeS),
    leaf: sample(0.2, leafS, removed),
    leafSurvivor: sample(0.2, leafS + 0.1, killed),
  });
  const report = leafPathReport([round(9, 1), round(1, 0.9), round(2, 1.7), round(3, 2.8)], 1);
  expect(report).toMatchObject({
    schema: "cell-e2e-leaf-path/v1",
    label: "report only: no timing threshold applies",
    samples: 3,
    discarded: 1,
    leafLessWholeUnit: {
      leaf: { childS: { p50: 0.1, p90: 0.1 }, responseS: { p50: -0.2, p90: -0.1 } },
      leafSurvivor: { childS: { p50: 0.1, p90: 0.1 }, responseS: { p50: -0.1, p90: 0 } },
    },
  });
  const { wholeUnit, leaf, leafSurvivor } = report.modes;
  expect(wholeUnit).toEqual({
    childS: { p50: 0.1, p90: 0.1 },
    stopS: { p50: 1.9, p90: 2.9 },
    responseS: { p50: 2, p90: 3 },
  });
  const outcomes = (mode: LeafMode): unknown => report.modes[mode].leaf?.outcomes;
  expect(outcomes("leaf")).toEqual({ reclaimed: 3, killed: 0 });
  expect(outcomes("leafSurvivor")).toEqual({ reclaimed: 0, killed: 3 });
  expect([leaf.leaf?.killMs, leafSurvivor.leaf?.killMs?.p50]).toEqual([undefined, 5]);
});

// Kills: the scenario left out of CI, timed nowhere, or its report missing from the summary step
// or the uploaded artifact; or a reporting step that can fail the job.
test("the Linux job runs the scenario with timings on and publishes its report", async () => {
  const workflow: unknown = Bun.YAML.parse(
    await Bun.file(join(ROOT, ".github/workflows/check.yml")).text(),
  );
  const jobs = isRecord(workflow) && isRecord(workflow["jobs"]) ? workflow["jobs"] : {};
  const steps: unknown = isRecord(jobs["check"]) ? jobs["check"]["steps"] : undefined;
  const named = (name: string): Record<string, unknown> => {
    const step = (Array.isArray(steps) ? (steps as unknown[]) : [])
      .filter(isRecord)
      .find((candidate) => candidate["name"] === name);
    if (step === undefined) throw new Error("no step named " + name);
    return step;
  };
  const suite = String(named("test end-to-end node and client on Linux")["run"]).trim().split("\n");
  expect(suite).toContain("export CELL_LEAF_TIMINGS=1");
  expect(suite.at(-1)).toBe("bun test ./node-e2e.test.ts");
  const report = named("report end-to-end reap timings on Linux (non-blocking)");
  expect(report["run"]).toContain(
    "for report in e2e-reap-single e2e-reap-sequential e2e-leaf-path",
  );
  const upload = named("upload end-to-end reap timing reports");
  const inputs = isRecord(upload["with"]) ? upload["with"] : {};
  expect(inputs["path"]).toContain("${{ runner.temp }}/e2e-leaf-path.json");
  for (const step of [report, upload]) expect(step["continue-on-error"]).toBe(true);
});
