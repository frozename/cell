import { createNodeService, type ExecTimingsMode } from "@cell/node";
import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { checkPhaseRow, phaseCorpusFailures, phaseRoundingS } from "./e2e/exec-phases.js";
import { fakeBackend } from "./e2e/fake-backend.js";
import { tempDirectory, writeClientState, writeFixtureRepo } from "./e2e/fixture.js";
import {
  childSeconds,
  cli,
  clientId,
  overheadReport,
  recordRun,
  type RunSample,
} from "./e2e/harness.js";
import { createIssuer, nodeDependencies } from "./e2e/node.js";

async function runOnce(execTimings: ExecTimingsMode | undefined): Promise<RunSample> {
  const worktree = await tempDirectory("phases-worktree");
  const stateDir = await tempDirectory("phases-state");
  try {
    await writeFixtureRepo(worktree, undefined, { lockfile: false });
    await writeClientState(stateDir, worktree, clientId);
    const { backend } = fakeBackend();
    const issuer = createIssuer();
    const service = await createNodeService(
      nodeDependencies(
        {
          backend,
          databasePath: join(stateDir, "node.db"),
          prepare: "none",
          ...(execTimings === undefined ? {} : { execTimings }),
        },
        issuer,
      ),
    );
    try {
      const config = { service, stateDir, bearer: issuer.issue(clientId) };
      return await recordRun(cli(worktree, "test", ["/bin/true"]), config, new Set<string>());
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all(
      [worktree, stateDir].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}

// Kills: keeping the strict five-field trailer grammar, so a node with timings in the trailer loses the child wall time.
test("child wall time is read from a trailer that carries phase timings", () => {
  expect(childSeconds("@@SANDBOX-RC 0 0.321 0.2 4096 request=0.001,run=0.3@@\n")).toBe(0.321);
  expect(childSeconds("@@SANDBOX-RC 0 0.321 0.2 4096 run=0.3,request=0.001@@\n")).toBeUndefined();
  expect(childSeconds("@@SANDBOX-RC 0 0.321 0.2 4096 @@\n")).toBeUndefined();
});

// Kills: dropping the trailer phases from the run sample, recording them from an untimed node, or losing the child time when phases are present.
test("a run against a node with trailer timings records every exec phase", async () => {
  const timed = await runOnce("trailer");
  expect(timed.rc).toBe(0);
  expect(timed.childS).toBeGreaterThanOrEqual(0);
  expect(Object.keys(timed.execPhasesS ?? {})).toEqual([
    "request",
    "admit",
    "spawn",
    "run",
    "collect",
    "finish",
  ]);
  const local = await runOnce("local");
  expect(local.rc).toBe(0);
  expect(local.execPhasesS).toBeUndefined();
  const untimed = await runOnce(undefined);
  expect(untimed.rc).toBe(0);
  expect(untimed.execPhasesS).toBeUndefined();
}, 30_000);

// Kills: a tolerance other than half a millisecond per listed phase, counting absent phases, a strict bound, or a floating-point comparison that rejects the exact bound.
test("a row's phases may exceed its exec span only by the trailer rounding", () => {
  expect(phaseRoundingS).toBe(0.0005);
  const two = { request: 0.1, run: 0.1005 };
  expect(checkPhaseRow({ execS: 0.2, phasesS: two })).toEqual({
    phaseSumS: 0.2005,
    residualS: -0.0005,
    toleranceS: 0.001,
    within: true,
  });
  expect(checkPhaseRow({ execS: 0.2, phasesS: { request: 0.1, run: 0.1011 } }).within).toBe(false);
  expect(checkPhaseRow({ execS: 0.2, phasesS: { run: 0.2005 } }).within).toBe(true);
  expect(checkPhaseRow({ execS: 0.2, phasesS: { run: 0.2006 } }).within).toBe(false);
  expect(checkPhaseRow({ execS: 0.25, phasesS: { run: 0.2 } })).toMatchObject({
    residualS: 0.05,
    within: true,
  });
});

function sample(execS: number, execPhasesS?: RunSample["execPhasesS"]): RunSample {
  return {
    rc: 0,
    stdout: "",
    stderr: "",
    totalS: 0.9,
    exchanges: [],
    verbs: {
      acquire: 0.1,
      connect: 0.01,
      hello: 0.02,
      syncPlan: 0.03,
      syncApply: 0.04,
      prepare: 0.14,
      exec: execS,
      release: 0.2,
    },
    childS: 0.1,
    syncApplyBytes: 1024,
    ...(execPhasesS === undefined ? {} : { execPhasesS }),
  };
}

const baseline = { cycleS: 0.2, execS: 0.1 };
const host = { parallelism: 4, podman: "podman version fixture" };

// Kills: publishing the section without phase data, aggregating the discarded warm-ups, counting a phase for rows that skipped it, or miscounting rows outside the tolerance.
test("the overhead report aggregates exec phases over the warm samples", () => {
  const phases = { request: 0.001, admit: 0, spawn: 0.05, run: 0.1, collect: 0.002, finish: 0 };
  const warm = [
    ...Array.from({ length: 8 }, () => sample(0.2, phases)),
    sample(0.2, { request: 0.001, admit: 0.003 }),
    sample(0.1, phases),
  ];
  const prefix = [sample(9, { run: 9 }), sample(9, { run: 9 })];
  const report = overheadReport([...prefix, ...warm], baseline, host);
  expect(report.execPhases).toEqual({
    tolerancePerPhaseS: 0.0005,
    rows: 10,
    rowsOutsideTolerance: 1,
    phaseSumS: { p50S: 0.153, p90S: 0.153, maxS: 0.153 },
    execResidualS: { p50S: 0.047, p90S: 0.047, maxS: 0.196 },
    phases: {
      request: { p50S: 0.001, p90S: 0.001, maxS: 0.001 },
      admit: { p50S: 0, p90S: 0, maxS: 0.003 },
      spawn: { p50S: 0.05, p90S: 0.05, maxS: 0.05 },
      run: { p50S: 0.1, p90S: 0.1, maxS: 0.1 },
      collect: { p50S: 0.002, p90S: 0.002, maxS: 0.002 },
      finish: { p50S: 0, p90S: 0, maxS: 0 },
    },
  });
  expect(
    overheadReport([...prefix, ...warm.map(() => sample(0.2))], baseline, host),
  ).not.toHaveProperty("execPhases");
  expect(() => overheadReport([...prefix, ...warm.slice(1), sample(0.2)], baseline, host)).toThrow(
    "Missing warm-run measurement: execPhasesS",
  );
});

// Kills: accepting a corpus without phase timings, with rows missing phases, with rows outside the tolerance, or with a phase no row passed through.
test("a timed corpus meets the phase acceptance only when every warm row is complete and within tolerance", () => {
  const phases = { request: 0.001, admit: 0, spawn: 0.05, run: 0.1, collect: 0.002, finish: 0 };
  const prefix = [sample(9, phases), sample(9, phases)];
  const warm = Array.from({ length: 10 }, () => sample(0.2, phases));
  expect(phaseCorpusFailures(overheadReport([...prefix, ...warm], baseline, host))).toEqual([]);
  expect(
    phaseCorpusFailures(
      overheadReport([...prefix, ...warm.map(() => sample(0.2))], baseline, host),
    ),
  ).toEqual(["no exec phase timings in the corpus"]);
  expect(
    phaseCorpusFailures(
      overheadReport([...prefix, ...warm.slice(1), sample(0.1, phases)], baseline, host),
    ),
  ).toEqual(["1 of 10 rows outside the phase tolerance"]);
  const { finish: _finish, ...partial } = phases;
  expect(
    phaseCorpusFailures(
      overheadReport([...prefix, ...warm.map(() => sample(0.2, partial))], baseline, host),
    ),
  ).toEqual(["no row passed through phase finish"]);
  expect(
    phaseCorpusFailures({
      samples: 10,
      execPhases: { rows: 9, rowsOutsideTolerance: 0, phases },
    }),
  ).toEqual(["9 of 10 warm rows carry phase timings"]);
});
