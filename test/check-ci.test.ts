import { expect, test } from "bun:test";
import { join } from "node:path";

import { bunVersionProblem, pinnedBunVersion } from "../scripts/bun-version.js";
import { loadSteps, selectSteps, WORKFLOWS } from "../scripts/check-ci.js";
import { isRecord, readJson, ROOT } from "./repo.js";

// Kills: check:ci silently dropping a blocking gate that CI runs.
test("check:ci replays every blocking CI gate", async () => {
  const runs = (await loadSteps(ROOT)).map((step) => step.run);
  for (const gate of [
    "bun install --frozen-lockfile",
    "bun run secrets:scan",
    "bun run private-identifiers:scan",
    "bun run format:check",
    "bun run lint",
    "bun run typecheck",
    "bun run test",
    "bash scripts/test-secret-scan.sh",
    "bun audit",
  ]) {
    expect({ gate, replayed: runs.some((run) => run.trim().startsWith(gate)) }).toEqual({
      gate,
      replayed: true,
    });
  }
});

// Kills: provisioning steps (CI tool downloads) replayed locally, or real gates mistaken for them.
test("only provisioning steps are skipped", () => {
  const workflow = {
    jobs: {
      a: {
        steps: [
          { uses: "actions/checkout" },
          { name: "provision tool", run: "curl" },
          { name: "lint", run: "bun run lint" },
        ],
      },
    },
  };
  expect(selectSteps(workflow, "Linux")).toEqual([{ name: "lint", run: "bun run lint" }]);
});

// Kills: check:ci replays a workflow step restricted to another runner OS or guesses an unknown condition.
test("check:ci selects OS-specific steps and rejects conditions it cannot evaluate", () => {
  const workflow = {
    jobs: {
      a: {
        steps: [
          { name: "linux", run: "podman test", if: "runner.os == 'Linux'" },
          { name: "mac", run: "seatbelt test", if: "runner.os == 'macOS'" },
        ],
      },
    },
  };
  expect(selectSteps(workflow, "macOS")).toEqual([
    { name: "mac", run: "seatbelt test", condition: "runner.os == 'macOS'" },
  ]);
  expect(() =>
    selectSteps(
      { jobs: { a: { steps: [{ name: "unknown", run: "true", if: "always()" }] } } },
      "Linux",
    ),
  ).toThrow("cannot evaluate");
});

// Kills: check:ci runs the Linux-only Podman steps on macOS, omits them on Linux, or runs the suite before cgroup delegation is provisioned.
test("check:ci applies the real Podman workflow condition", async () => {
  const linuxStepName = "test rootless Podman backend on Linux";
  const macSteps = await loadSteps(ROOT, "macOS");
  const linuxSteps = await loadSteps(ROOT, "Linux");
  const linuxStep = linuxSteps.find((step) => step.name === linuxStepName);
  expect(macSteps.some((step) => step.name === linuxStepName)).toBe(false);
  expect(linuxStep?.condition).toBe("runner.os == 'Linux'");
  expect(linuxStep?.run.trim().split("\n").slice(-2)).toEqual([
    "cd packages/backends",
    "bun test ./test/linux-real/*.test.ts",
  ]);
  // Provisioning steps are never replayed locally, so read this one from the workflow itself.
  const provisionStepName = "provision rootless Podman cgroup delegation on Linux";
  expect(macSteps.some((step) => step.name === provisionStepName)).toBe(false);
  expect(linuxSteps.some((step) => step.name === provisionStepName)).toBe(false);
  const workflow: unknown = Bun.YAML.parse(
    await Bun.file(join(ROOT, ".github/workflows/check.yml")).text(),
  );
  const jobs = isRecord(workflow) && isRecord(workflow["jobs"]) ? workflow["jobs"] : {};
  const steps = Object.values(jobs).flatMap((job) =>
    listOf(isRecord(job) ? job["steps"] : undefined).filter(isRecord),
  );
  const names = steps.map((step) => step["name"]);
  const provision = steps.find((step) => step["name"] === provisionStepName);
  expect(provision?.["if"]).toBe("runner.os == 'Linux'");
  expect(provision?.["run"]).toContain("sudo usermod --add-subuids 100000-165535");
  expect(provision?.["run"]).toContain("sudo usermod --add-subgids 100000-165535");
  expect(provision?.["run"]).toContain("Delegate=cpu cpuset io memory pids");
  expect(names.indexOf(provisionStepName)).toBeGreaterThanOrEqual(0);
  expect(names.indexOf(provisionStepName)).toBeLessThan(names.indexOf(linuxStepName));
});

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function setupBunVersion(step: unknown): unknown[] {
  if (!isRecord(step) || !String(step["uses"]).startsWith("oven-sh/setup-bun@")) {
    return [];
  }
  return [isRecord(step["with"]) ? step["with"]["bun-version"] : undefined];
}

/** The bun-version of every oven-sh/setup-bun step in a workflow. */
function setupBunVersions(workflow: unknown): unknown[] {
  const jobs = isRecord(workflow) && isRecord(workflow["jobs"]) ? workflow["jobs"] : {};
  return Object.values(jobs).flatMap((job) =>
    listOf(isRecord(job) ? job["steps"] : undefined).flatMap((step) => setupBunVersion(step)),
  );
}

// Kills: a workflow provisioning a Bun other than the packageManager pin.
test("every workflow sets up the Bun that packageManager pins", async () => {
  const pinned = pinnedBunVersion((await readJson("package.json"))["packageManager"]);
  expect(pinned).toBe(Bun.version);
  let found = 0;
  for (const path of WORKFLOWS) {
    const versions = setupBunVersions(Bun.YAML.parse(await Bun.file(join(ROOT, path)).text()));
    found += versions.length;
    expect({ path, versions }).toEqual({ path, versions: versions.map(() => pinned) });
  }
  expect(found).toBeGreaterThan(0);
});

// Kills: the version check accepting a different Bun, or a packageManager that is not an exact Bun pin.
test("the Bun version check accepts only the exact pin", () => {
  expect(pinnedBunVersion("bun@1.4.3")).toBe("1.4.3");
  expect(() => pinnedBunVersion("bun@^1.4.3")).toThrow();
  expect(() => pinnedBunVersion("npm@10.0.0")).toThrow();
  expect(() => pinnedBunVersion(undefined)).toThrow();
  expect(bunVersionProblem("1.4.3", "1.4.3")).toBeUndefined();
  expect(bunVersionProblem("1.4.3", "1.3.14")).toContain("1.3.14");
});

// Kills: check:ci running its steps without first checking the Bun version.
test("check:ci checks the pinned Bun version before any step", async () => {
  const source = await Bun.file(join(ROOT, "scripts/check-ci.ts")).text();
  const main = source.slice(source.indexOf("async function main"));
  expect(main.indexOf("await assertPinnedBun(")).toBeGreaterThan(-1);
  expect(main.indexOf("await assertPinnedBun(")).toBeLessThan(main.indexOf("loadSteps("));
});

// Kills: the end-to-end step dropped from Linux CI, replayed on macOS, run before the Podman backend step, or pointed at another suite.
test("check:ci runs the end-to-end suite after the Linux Podman backend suite", async () => {
  const name = "test end-to-end node and client on Linux";
  const macSteps = await loadSteps(ROOT, "macOS");
  const linuxSteps = await loadSteps(ROOT, "Linux");
  const e2e = linuxSteps.find((step) => step.name === name);
  expect(macSteps.some((step) => step.name === name)).toBe(false);
  expect(e2e?.condition).toBe("runner.os == 'Linux'");
  expect(e2e?.run.trim().split("\n").slice(-2)).toEqual([
    "cd test/linux-real",
    "bun test ./node-e2e.test.ts",
  ]);
  expect(e2e?.run).toContain("trap cleanup_e2e EXIT");
  expect(e2e?.run).toContain("system reset --force");
  expect(e2e?.run).toContain("$GITHUB_STEP_SUMMARY");

  const workflow = await Bun.file(join(ROOT, ".github/workflows/check.yml")).text();
  const backendIndex = workflow.indexOf("name: test rootless Podman backend on Linux");
  expect(backendIndex).toBeGreaterThanOrEqual(0);
  expect(workflow.indexOf("name: " + name)).toBeGreaterThan(backendIndex);
});
