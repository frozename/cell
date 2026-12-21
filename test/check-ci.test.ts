import { expect, test } from "bun:test";
import { join } from "node:path";

import { bunVersionProblem, pinnedBunVersion } from "../scripts/bun-version.js";
import { loadSteps, selectSteps } from "../scripts/check-ci.js";
import {
  bunPinMismatches,
  bunPinsIn,
  unpinnedUses,
  unversionedAptPackages,
} from "../scripts/ci-policy.js";
import { isRecord, readJson, repoFiles, ROOT } from "./repo.js";

/** Every tracked or new workflow file, so a new workflow is checked before it lands. */
async function workflowFiles(): Promise<string[]> {
  return (await repoFiles(".github/workflows")).filter((file) => file.endsWith(".yml"));
}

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

// Kills: check:ci runs the Linux-only Podman steps on macOS, omits them on Linux, or runs the suite before cgroup delegation and quota slots are provisioned.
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

  const quotaStepName = "provision adversarial quota slots on Linux";
  const quotaProvision = steps.find((step) => step["name"] === quotaStepName);
  expect(quotaProvision?.["if"]).toBe("runner.os == 'Linux'");
  expect(quotaProvision?.["run"]).toContain(
    'sudo sh scripts/provision-quota-slots.sh setup "$RUNNER_TEMP/cell-quota"',
  );
  expect(names.indexOf(quotaStepName)).toBeGreaterThanOrEqual(0);
  expect(names.indexOf(quotaStepName)).toBeLessThan(names.indexOf(linuxStepName));
  expect(linuxStep?.run).toContain("CELL_REAL_QUOTA_WORKSPACES");
  expect(linuxStep?.run).toContain("CELL_REAL_QUOTA_SLOT_PROJECT");
  expect(linuxStep?.run).toContain("CELL_REAL_QUOTA_SLOT_B_PROJECT");
  expect(linuxStep?.run).toContain('export TMPDIR="$QUOTA_MOUNT/tmp"');
  expect(linuxStep?.run).toContain("CELL_REQUIRE_ADVERSARIAL_ALL=1");
  expect(linuxStep?.run).toContain('provision-quota-slots.sh" cleanup');
});

// Kills: the CI quota helper dropping enforced XFS project quota, either provisioned slot, or the documented byte and inode caps.
test("the quota provisioning helper uses the documented XFS slot recipe", async () => {
  const script = await Bun.file(join(ROOT, "scripts/provision-quota-slots.sh")).text();
  expect(script).toContain("set -eu");
  expect(script).toContain("mount -t xfs -o prjquota");
  for (const [slot, project] of [
    ["slot-0", "101"],
    ["slot-b", "102"],
  ] as const) {
    expect(script).toContain(`chattr +P -p ${project} "$workspaces/${slot}"`);
    expect(script).toContain(`limit -p bsoft=0 bhard=1048576 isoft=0 ihard=64 ${project}`);
  }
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
  for (const path of await workflowFiles()) {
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

// Kills: the embedder example left unexercised end to end on Linux, or replayed on macOS.
test("check:ci runs the embedder example end to end after the Linux e2e suite", async () => {
  const name = "run the embedder example end to end on Linux";
  const macSteps = await loadSteps(ROOT, "macOS");
  const linuxSteps = await loadSteps(ROOT, "Linux");
  const step = linuxSteps.find((candidate) => candidate.name === name);
  expect(macSteps.some((candidate) => candidate.name === name)).toBe(false);
  expect(step?.condition).toBe("runner.os == 'Linux'");
  expect(step?.run).toContain("bun examples/embedder/main.ts");
  expect(step?.run).toContain("hello from cell");
  expect(step?.run).toContain("trap cleanup_embedder EXIT");
  expect(step?.run).toContain("system reset --force");
  const workflow = await Bun.file(join(ROOT, ".github/workflows/check.yml")).text();
  const e2eIndex = workflow.indexOf("name: test end-to-end node and client on Linux");
  expect(e2eIndex).toBeGreaterThanOrEqual(0);
  expect(workflow.indexOf("name: " + name)).toBeGreaterThan(e2eIndex);
});

// Kills: a run step interpolating github.event text or a secret into shell, where quoting cannot protect it.
test("no workflow run step interpolates event text or secrets", async () => {
  const offenders: string[] = [];
  for (const path of await workflowFiles()) {
    const workflow: unknown = Bun.YAML.parse(await Bun.file(join(ROOT, path)).text());
    for (const run of workflowRunStrings(workflow)) {
      if (
        typeof run === "string" &&
        run.includes("${{") &&
        (run.includes("github.event") || run.includes("secrets."))
      ) {
        offenders.push(`${path}: ${run.split("\n")[0] ?? ""}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});

/** Every `run` string of every step of every job in a parsed workflow. */
function workflowRunStrings(workflow: unknown): unknown[] {
  const jobs = isRecord(workflow) && isRecord(workflow["jobs"]) ? workflow["jobs"] : {};
  return Object.values(jobs).flatMap((job) =>
    listOf(isRecord(job) ? job["steps"] : undefined)
      .filter(isRecord)
      .map((step) => step["run"]),
  );
}

// Kills: the pr-text workflow missing, running on the wrong event set, or holding extra permissions.
test("the pr-text workflow scans PR text on pull_request edits with read-only permissions", async () => {
  const path = join(ROOT, ".github/workflows/pr-text.yml");
  expect(await Bun.file(path).exists()).toBe(true);
  const workflow: unknown = Bun.YAML.parse(await Bun.file(path).text());
  const on = isRecord(workflow) ? workflow["on"] : undefined;
  const pullRequest = isRecord(on) ? on["pull_request"] : undefined;
  const types = isRecord(pullRequest) ? pullRequest["types"] : undefined;
  expect(listOf(types).sort()).toEqual(["edited", "opened", "reopened", "synchronize"]);
  expect(isRecord(workflow) ? workflow["permissions"] : undefined).toEqual({
    contents: "read",
  });
  expect(
    workflowRunStrings(workflow).some(
      (run) => typeof run === "string" && run.includes("--pr-text"),
    ),
  ).toBe(true);
});

// Kills: a tag-pinned or unpinned action slipping into any workflow.
test("every workflow action use is pinned to a full SHA", async () => {
  const offenders: string[] = [];
  for (const path of await workflowFiles()) {
    const text = await Bun.file(join(ROOT, path)).text();
    for (const use of unpinnedUses(text)) {
      offenders.push(`${path}: ${use}`);
    }
  }
  expect(offenders).toEqual([]);
});

// Kills: unpinnedUses accepting a tag ref where a full commit SHA is required.
test("unpinnedUses reports tag-pinned actions", () => {
  expect(unpinnedUses("      - uses: actions/checkout@v4\n")).toEqual(["actions/checkout@v4"]);
  expect(
    unpinnedUses("      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\n"),
  ).toEqual([]);
});

// Kills: a Bun version pinned somewhere other than the packageManager pin.
test("every Bun pin site uses the packageManager version", async () => {
  const pinned = pinnedBunVersion((await readJson("package.json"))["packageManager"]);
  const texts: Record<string, string> = {};
  for (const path of [...(await workflowFiles()), "images/Containerfile"]) {
    texts[path] = await Bun.file(join(ROOT, path)).text();
  }
  expect(bunPinMismatches(texts, pinned)).toEqual([]);
  expect(Object.values(texts).flatMap(bunPinsIn).length).toBeGreaterThan(0);
});

// Kills: bunPinMismatches silently accepting a seeded wrong version.
test("bunPinMismatches reports each non-matching pin site", () => {
  const seeded = bunPinMismatches(
    {
      "wf.yml": "          bun-version: 9.9.9\n",
      "images/Containerfile": `FROM oven/bun:9.9.9@sha256:${"a".repeat(64)}\n`,
      "check.yml": `= "9.9.9" ; test "$(podman run x bun --version)" = "9.9.9"\n`,
    },
    "1.4.3",
  );
  expect(seeded).toEqual(["wf.yml: 9.9.9", "images/Containerfile: 9.9.9", "check.yml: 9.9.9"]);
});

// Kills: a missing weekly schedule trigger on either workflow.
test("check and security workflows run on a weekly schedule", async () => {
  for (const file of ["check.yml", "security.yml"]) {
    const workflow: unknown = Bun.YAML.parse(
      await Bun.file(join(ROOT, ".github/workflows", file)).text(),
    );
    const on = isRecord(workflow) ? workflow["on"] : undefined;
    const schedule = isRecord(on) ? on["schedule"] : undefined;
    const crons = listOf(schedule)
      .filter(isRecord)
      .map((entry) => entry["cron"])
      .filter((cron) => typeof cron === "string");
    expect({ file, scheduled: crons.length > 0 }).toEqual({ file, scheduled: true });
  }
});

// Kills: a missing dependabot ecosystem so action and Bun pins drift unmonitored.
test("dependabot.yml updates github-actions and bun weekly", async () => {
  const dependabot: unknown = Bun.YAML.parse(
    await Bun.file(join(ROOT, ".github/dependabot.yml")).text(),
  );
  expect(isRecord(dependabot) ? dependabot["version"] : undefined).toBe(2);
  const updates = isRecord(dependabot) ? listOf(dependabot["updates"]) : [];
  const ecosystems = new Map<string, string>();
  for (const entry of updates.filter(isRecord)) {
    const ecosystem = entry["package-ecosystem"];
    const schedule = isRecord(entry["schedule"]) ? entry["schedule"]["interval"] : undefined;
    if (typeof ecosystem === "string") {
      ecosystems.set(ecosystem, `${String(entry["directory"])} ${String(schedule)}`);
    }
  }
  expect(ecosystems.get("github-actions")).toBe("/ weekly");
  expect(ecosystems.get("bun")).toBe("/ weekly");
});

// Kills: a package.json override landing without a documented reason and removal criterion.
test("every package.json override is documented in CONTRIBUTING.md", async () => {
  const manifest = await readJson("package.json");
  const overrides = isRecord(manifest["overrides"]) ? Object.keys(manifest["overrides"]) : [];
  const contributing = await Bun.file(join(ROOT, "CONTRIBUTING.md")).text();
  const sectionStart = contributing.indexOf("Dependency overrides");
  if (overrides.length > 0) {
    expect(sectionStart).toBeGreaterThanOrEqual(0);
  }
  const section = contributing.slice(Math.max(0, sectionStart));
  for (const name of overrides) {
    expect({ name, documented: section.includes(name) }).toEqual({ name, documented: true });
  }
});

// Kills: a second typescript-eslint family version creeping back into the lockfile.
test("bun.lock holds a single typescript-eslint version", async () => {
  const lock = await Bun.file(join(ROOT, "bun.lock")).text();
  const versions = [
    ...lock.matchAll(/\["(?:typescript-eslint|@typescript-eslint\/)[^"@]*@(\d+\.\d+\.\d+)"/g),
  ].map((match) => match[1]);
  expect(versions.length).toBeGreaterThan(0);
  expect([...new Set(versions)]).toHaveLength(1);
});

// Kills: an apt-get install package token without an exact version surviving review.
test("unversionedAptPackages flags only unversioned packages", () => {
  expect(unversionedAptPackages("RUN apt-get install -y git\n")).toEqual(["git"]);
  expect(unversionedAptPackages("RUN apt-get install -y git=1:2.0-1\n")).toEqual([]);
  expect(
    unversionedAptPackages(
      "RUN apt-get install -y --no-install-recommends ca-certificates=1 git=2 \\\n && rm -rf /var/lib/apt/lists/*\n",
    ),
  ).toEqual([]);
  expect(unversionedAptPackages("# a bare `apt-get install` is not reproducible\n")).toEqual([]);
  expect(unversionedAptPackages("RUN apt-get install -y git=1 # comment\n")).toEqual([]);
});

// Kills: a bare apt-get install package in the real image definition.
test("the Containerfile apt layer pins every package version", async () => {
  const containerfile = await Bun.file(join(ROOT, "images/Containerfile")).text();
  expect(unversionedAptPackages(containerfile)).toEqual([]);
});
