import { createNodeService } from "@cell/node";
import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { fakeBackend } from "./e2e/fake-backend.js";
import { tempDirectory, writeClientState, writeFixtureRepo } from "./e2e/fixture.js";
import { clientId } from "./e2e/harness.js";
import { createIssuer, nodeDependencies } from "./e2e/node.js";
import { type ReapTiming, sequentialReport } from "./e2e/reap-report.js";
import { sequentialLease, type SequentialLease, type SequentialRound } from "./e2e/sequential.js";

// Kills: running a repeat exec without its own sync-plan and sync-apply, reusing an exec id on the lease, or acquiring a lease per exec.
test("the sequential driver runs each exec of one lease after its own sync", async () => {
  const worktree = await tempDirectory("sequential-worktree");
  const stateDir = await tempDirectory("sequential-state");
  try {
    await writeFixtureRepo(worktree, undefined, { lockfile: false });
    await writeClientState(stateDir, worktree, clientId);
    const { backend } = fakeBackend();
    const issuer = createIssuer();
    const bearer = issuer.issue(clientId);
    const service = await createNodeService(
      nodeDependencies(
        { backend, databasePath: join(stateDir, "node.db"), prepare: "none" },
        issuer,
      ),
    );
    try {
      const granted = new Set<string>();
      const lease = await sequentialLease(worktree, { service, stateDir, bearer }, granted, 3, [
        "/bin/true",
      ]);
      expect(granted.size).toBe(1);
      expect(lease.rounds.map(({ rc, exchanges }) => ({ rc, exchanges }))).toEqual(
        Array.from({ length: 3 }, () => ({
          rc: 0,
          exchanges: ["sync-plan", "sync-apply", "exec"],
        })),
      );
      for (const round of lease.rounds) {
        expect(Object.keys(round.verbs)).toEqual(["syncPlan", "syncApply", "exec"]);
        expect(round.childS).toBeGreaterThanOrEqual(0);
      }
      expect(lease.releaseS).toBeGreaterThanOrEqual(0);
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all(
      [worktree, stateDir].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}, 30_000);

function round(execS: number, childS: number): SequentialRound {
  return {
    rc: 0,
    verbs: { syncPlan: 0.01, syncApply: 0.02, prepare: 0.03, exec: execS },
    exchanges: ["sync-plan", "sync-apply", "prepare", "exec"],
    childS,
  };
}

// Kills: mixing the first exec of a lease into the repeat statistics, taking the overhead from a verb other than exec, or reporting leases with a single or unequal number of execs.
test("the sequential report keeps the first exec of each lease apart from the repeats", () => {
  const one: SequentialLease = {
    rounds: [round(1, 0.1), round(0.3, 0.1), round(0.4, 0.1)],
    releaseS: 0.2,
  };
  const two: SequentialLease = {
    rounds: [round(2, 0.1), round(0.5, 0.1), round(0.6, 0.1)],
    releaseS: 0.4,
  };
  const verbs = { syncPlan: 0.01, syncApply: 0.02, prepare: 0.03 };
  const timings: ReapTiming[] = [{ stopMs: 5, startMs: 6, scratchMs: 7, scratchOutcome: "ok" }];
  expect(sequentialReport([one, two], timings)).toEqual({
    schema: "cell-e2e-reap-sequential/v2",
    label: "report only: no timing threshold applies",
    leases: 2,
    execsPerLease: 3,
    first: {
      samples: 2,
      execOverheadS: { p50S: 0.9, p90S: 1.9 },
      verbsP50S: { ...verbs, exec: 1 },
    },
    repeat: {
      samples: 4,
      execOverheadS: { p50S: 0.3, p90S: 0.5 },
      verbsP50S: { ...verbs, exec: 0.4 },
    },
    verbsReleaseP50S: 0.2,
    reap: {
      n: 1,
      stopMs: { p50: 5, p90: 5 },
      startMs: { p50: 6, p90: 6 },
      scratchMs: { p50: 7, p90: 7 },
      scratchOutcomes: { ok: 1, failed: 0, superseded: 0 },
    },
  });
  expect(sequentialReport([one, two], []).reap).toBeUndefined();
  expect(() => sequentialReport([{ rounds: [round(1, 0.1)], releaseS: 0.1 }], [])).toThrow();
  expect(() =>
    sequentialReport([one, { rounds: [round(1, 0.1), round(1, 0.1)], releaseS: 0.1 }], []),
  ).toThrow();
});
