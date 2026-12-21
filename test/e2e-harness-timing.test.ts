import type { AcquireResponse } from "@cell/contract";
import type { ControlResult } from "@cell/node";

import { createNodeService } from "@cell/node";
import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { fakeBackend } from "./e2e/fake-backend.js";
import { tempDirectory, writeClientState, writeFixtureRepo } from "./e2e/fixture.js";
import {
  ciCellOverheadP50MaxS,
  cli,
  clientId,
  controlAdapter,
  overheadReport,
  recorder,
  recordRun,
  type RunSample,
  settleSpawns,
  type SpawnSource,
} from "./e2e/harness.js";
import { createIssuer, directRequest, nodeDependencies } from "./e2e/node.js";

function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let ms = 0;
  return {
    now: () => ms,
    advance: (by): void => {
      ms += by;
    },
  };
}

// Kills: reading the clock around the marks instead of the call, counting observer parsing in a verb span, or replacing the per-call sum with the last call.
test("a verb span holds only the call, not the marks around it or the later parse", async () => {
  const clock = fakeClock();
  const log: string[] = [];
  const record = recorder(
    new Set<string>(),
    {
      mark: () => {
        clock.advance(700);
        return log.length;
      },
      between: (from, to) => {
        clock.advance(1000);
        return Promise.resolve(log.slice(from, to));
      },
    },
    clock.now,
  );
  const acquire = (): Promise<ControlResult<AcquireResponse>> => {
    clock.advance(250);
    log.push("create", "start");
    return Promise.resolve({
      ok: true,
      data: { ok: false, reason: "ConcurrencyCap", detail: "fixture refusal" },
    });
  };
  const control = controlAdapter(
    {
      acquire,
      renew: () => Promise.reject(new Error("Unexpected renew")),
      release: () => Promise.reject(new Error("Unexpected release")),
    },
    "e2e-bearer-fixture",
    record,
  );
  await control.acquire(directRequest);
  expect(record.verbs.acquire).toBe(0.25);
  await control.acquire(directRequest);
  expect(record.verbs.acquire).toBe(0.5);
  const beforeSettle = clock.now();
  expect(beforeSettle).toBe(2 * (250 + 2 * 700));

  expect(await settleSpawns(record)).toEqual({ acquire: { create: 2, start: 2 } });
  expect(clock.now()).toBe(beforeSettle + 2 * 1000);
  expect(record.verbs.acquire).toBe(0.5);
});

// Kills: taking the run total after the spawn spans are parsed, excluding the marks taken inside the run from the total, or counting the marks inside the verb spans.
test("a run total spans the run only and parsing the spans afterwards is excluded", async () => {
  const worktree = await tempDirectory("timing-worktree");
  const stateDir = await tempDirectory("timing-state");
  try {
    await writeFixtureRepo(worktree, undefined, { lockfile: false });
    await writeClientState(stateDir, worktree, clientId);
    const { backend, spawns } = fakeBackend();
    const clock = fakeClock();
    const markStepMs = 10;
    const parseStepMs = 5000;
    let marks = 0;
    let parses = 0;
    const observed: SpawnSource = {
      mark: () => {
        marks += 1;
        clock.advance(markStepMs);
        return spawns.mark();
      },
      between: (from, to) => {
        parses += 1;
        clock.advance(parseStepMs);
        return spawns.between(from, to);
      },
    };
    const issuer = createIssuer();
    const service = await createNodeService(
      nodeDependencies(
        { backend, databasePath: join(stateDir, "node.db"), prepare: "none" },
        issuer,
      ),
    );
    try {
      const config = { service, stateDir, bearer: issuer.issue(clientId) };
      const run = await recordRun(
        cli(worktree, "test", ["/bin/true"]),
        config,
        new Set<string>(),
        observed,
        clock.now,
      );
      expect(run.rc).toBe(0);
      expect(marks).toBeGreaterThan(0);
      expect(parses).toBe(marks / 2);
      expect(clock.now()).toBe(marks * markStepMs + parses * parseStepMs);
      expect(run.totalS).toBe((marks * markStepMs) / 1000);
      expect(Object.values(run.verbs)).not.toHaveLength(0);
      expect(Object.values(run.verbs).every((seconds) => seconds === 0)).toBe(true);
      expect(run.spawns?.acquire).toEqual({ create: 1, start: 1 });
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all(
      [worktree, stateDir].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}, 30_000);

function overheadSample(totalS: number): RunSample {
  return {
    rc: 0,
    stdout: "",
    stderr: "",
    totalS,
    exchanges: [],
    verbs: {
      acquire: 0.1,
      connect: 0.01,
      hello: 0.02,
      syncPlan: 0.03,
      syncApply: 0.04,
      prepare: 0.14,
      exec: 0.2,
      release: 0.2,
    },
    childS: 0.1,
    syncApplyBytes: 1024,
  };
}

const baseline = { cycleS: 0.3, execS: 0.2 };
const host = { parallelism: 4, podman: "podman version fixture" };
const prefix = [overheadSample(10), overheadSample(12)];

function reportFor(totalS: number): ReturnType<typeof overheadReport> {
  const warm = Array.from({ length: 10 }, () => overheadSample(totalS));
  return overheadReport([...prefix, ...warm], baseline, host);
}

// Kills: subtracting one lifecycle, dropping the exec baseline, subtracting the two lifecycles at different weights, or computing p90 overhead from the p50 total.
test("cell overhead is the total minus two lifecycles and one exec baseline", () => {
  const warm = [
    ...Array.from({ length: 8 }, () => overheadSample(2.3)),
    overheadSample(4),
    overheadSample(4),
  ];
  const report = overheadReport([...prefix, ...warm], baseline, host);
  expect(report.baseline).toEqual({ ...baseline, lifecyclesPerRun: 2 });
  expect(report.totalS).toMatchObject({ p50S: 2.3, p90S: 4 });
  expect(report.cellOverheadP50S).toBe(1.5);
  expect(report.cellOverheadP90S).toBe(3.2);
});

// Kills: comparing against a different bound, a strict comparison at 1.5s, rounding overhead away from the boundary, or a changed CI overhead bound.
test("the CI overhead bound is 1.5s inclusive for the two-lifecycle baseline", () => {
  expect(ciCellOverheadP50MaxS).toBe(1.5);
  const within = (totalS: number): boolean =>
    reportFor(totalS).cellOverheadP50S <= ciCellOverheadP50MaxS;
  expect(reportFor(2.299).cellOverheadP50S).toBe(1.499);
  expect(reportFor(2.3).cellOverheadP50S).toBe(1.5);
  expect(reportFor(2.301).cellOverheadP50S).toBe(1.501);
  expect(within(2.299)).toBe(true);
  expect(within(2.3)).toBe(true);
  expect(within(2.301)).toBe(false);
});
