import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadSteps } from "../scripts/check-ci.js";
import { isRecord, ROOT } from "./repo.js";

const podmanName = "test rootless Podman backend on Linux";
const reportName = "report helper spawn timings on Linux";
const uploadName = "upload helper spawn timings";

interface Workflow {
  readonly job: Record<string, unknown>;
  readonly steps: Record<string, unknown>[];
}

async function workflow(): Promise<Workflow> {
  const parsed: unknown = Bun.YAML.parse(
    await Bun.file(join(ROOT, ".github/workflows/check.yml")).text(),
  );
  const jobs = isRecord(parsed) && isRecord(parsed["jobs"]) ? parsed["jobs"] : {};
  const job = jobs["check"];
  if (!isRecord(job) || !Array.isArray(job["steps"])) throw new Error("no check job");
  return { job, steps: (job["steps"] as unknown[]).filter(isRecord) };
}

function named(steps: readonly Record<string, unknown>[], name: string): Record<string, unknown> {
  const step = steps.find((candidate) => candidate["name"] === name);
  if (step === undefined) throw new Error(`workflow has no step named ${name}`);
  return step;
}

function runOf(step: Record<string, unknown>): string {
  const run = step["run"];
  if (typeof run !== "string") throw new Error("step has no run");
  return run;
}

// Kills: timings enabled for steps other than the real Podman suite, or not enabled there, or errexit left on for the capture pipeline.
test("CELL_HELPER_TIMINGS is set on the real Podman test command and nowhere else", async () => {
  const { steps } = await workflow();
  for (const step of steps) {
    const text = JSON.stringify(step);
    const mentions = text.includes("CELL_HELPER_TIMINGS");
    expect(mentions).toBe(step["name"] === podmanName);
  }
  const run = runOf(named(steps, podmanName));
  expect(run).toContain("CELL_HELPER_TIMINGS=1 bun test ./test/linux-real/*.test.ts");
  expect(run).not.toMatch(/linux-real\/\*\.test\.ts[^\n]*\|\| (?:true|:|exit 0)/);
  const lines = run.split("\n");
  const suite = lines.findIndex((line) => line.includes("bun test ./test/linux-real/*.test.ts"));
  const suiteLine = lines[suite];
  if (suiteLine === undefined) throw new Error("the Podman step runs no suite");
  expect(suiteLine).toContain('suite_status="${PIPESTATUS[0]}"');
  expect(lines.slice(suite - 1, suite + 3)).toEqual([
    "set +e",
    suiteLine,
    "set -e",
    'exit "$suite_status"',
  ]);
  expect(await loadSteps(ROOT, "macOS").then((all) => all.map((step) => step.name))).not.toContain(
    podmanName,
  );
});

// Kills: the reporting or upload step able to fail the job, with no deadline, or run before the suite.
test("the report and upload steps are Linux-only, non-blocking, bounded and after the suite", async () => {
  const { steps } = await workflow();
  for (const name of [reportName, uploadName]) {
    const step = named(steps, name);
    expect(step["if"]).toBe("always() && runner.os == 'Linux'");
    expect(step["continue-on-error"]).toBe(true);
    expect(step["timeout-minutes"]).toBeGreaterThan(0);
    expect(step["timeout-minutes"]).toBeLessThanOrEqual(10);
  }
  const names = steps.map((step) => step["name"]);
  expect(names.indexOf(reportName)).toBeGreaterThan(names.indexOf(podmanName));
  expect(names.indexOf(uploadName)).toBe(names.indexOf(reportName) + 1);
  expect(runOf(named(steps, reportName))).toContain("bun scripts/helper-timing-report.ts");
  expect(runOf(named(steps, reportName))).toContain('>> "$GITHUB_STEP_SUMMARY"');
  expect(named(steps, podmanName)["continue-on-error"]).toBeUndefined();
});

// Kills: an unpinned upload action, an artifact path the report step does not write, the raw stderr log reachable from the upload, or a job budget raised without a reason.
test("the upload is pinned, names only the generated reports, and the job timeout is unchanged", async () => {
  const { steps, job } = await workflow();
  const upload = named(steps, uploadName);
  expect(upload["uses"]).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
  expect(upload["with"]).toEqual({
    name: "helper-timings",
    path:
      [
        "${{ runner.temp }}/helper-timings/helper-timings.json",
        "${{ runner.temp }}/helper-timings/helper-timings.md",
      ].join("\n") + "\n",
    "if-no-files-found": "warn",
  });
  const podman = runOf(named(steps, podmanName));
  expect(podman).toContain('raw_dir="$RUNNER_TEMP/helper-timings-raw"');
  expect(podman).not.toContain('"$RUNNER_TEMP/helper-timings"');
  const report = runOf(named(steps, reportName));
  expect(report).toContain('"$RUNNER_TEMP/helper-timings-raw/stderr.log" "$timings_dir"');
  expect(JSON.stringify(upload)).not.toContain("stderr.log");
  expect(JSON.stringify(upload)).not.toContain("-raw");
  expect(job["timeout-minutes"]).toBe(30);
});

/**
 * How the step's script can run: GitHub's default `bash -e`, an explicit `shell: bash`
 * (`-eo pipefail`), and the local `check:ci` replay (`-euo pipefail`).
 */
const shellModes = [["-e"], ["-eo", "pipefail"], ["-euo", "pipefail"]] as const;
type ShellMode = (typeof shellModes)[number];

type Sabotage = "none" | "directory-is-file" | "log-is-directory" | "capture-exits-non-zero";

async function writeFakes(
  directory: string,
  exitCode: number,
  sabotage: Sabotage,
): Promise<string> {
  const bin = join(directory, "bin");
  await mkdir(bin);
  if (sabotage === "directory-is-file") await writeFile(join(directory, "helper-timings-raw"), "");
  if (sabotage === "log-is-directory")
    await mkdir(join(directory, "helper-timings-raw/stderr.log"), { recursive: true });
  if (sabotage === "capture-exits-non-zero") {
    // tee passes stderr on, as a tee that cannot write its file does, and then both it and the
    // cat fallback fail: under pipefail the pipeline's status is theirs, not the suite's.
    await writeFile(join(bin, "tee"), "#!/bin/sh\n/bin/cat >&2\nexit 3\n", { mode: 0o755 });
    await writeFile(join(bin, "cat"), "#!/bin/sh\nexit 4\n", { mode: 0o755 });
  }
  await writeFile(
    join(bin, "bun"),
    `#!/bin/sh\nprintf '%s\\n' "$CELL_HELPER_TIMINGS" > "$RUNNER_TEMP/env"\necho suite-out\necho 'HELPER_TIMING_JSON {}' >&2\necho suite-err >&2\nexit ${String(exitCode)}\n`,
    { mode: 0o755 },
  );
  return bin;
}

/** The tail of the Podman step that runs the suite, executed against a fake `bun`. */
async function runSuiteTail(
  exitCode: number,
  sabotage: Sabotage = "none",
  shell: ShellMode = ["-e"],
): Promise<{ code: number; stderr: string; stdout: string; log: string; env: string }> {
  const directory = await mkdtemp(join(tmpdir(), "cell-timing-ci-"));
  try {
    const run = runOf(named((await workflow()).steps, podmanName));
    const lines = run.split("\n");
    const first = lines.findIndex((candidate) => candidate.startsWith("raw_dir="));
    const last = lines.findIndex((candidate) => candidate.startsWith("exit "));
    expect(first).toBeGreaterThan(0);
    expect(last).toBeGreaterThan(first);
    const bin = await writeFakes(directory, exitCode, sabotage);
    const child = Bun.spawn({
      cmd: ["/bin/bash", ...shell, "-c", lines.slice(first, last + 1).join("\n")],
      env: { PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: directory },
      cwd: directory,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const log =
      sabotage === "none"
        ? await readFile(join(directory, "helper-timings-raw/stderr.log"), "utf8")
        : "";
    const env = await readFile(join(directory, "env"), "utf8");
    return { code, stderr, stdout, log, env };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Kills: capturing stderr changing the suite's pass/fail result, losing its output, or the variable not reaching the suite, in any shell mode the step can run under.
test.each(shellModes.map((shell) => [shell] as const))(
  "the real test step keeps the suite's exit status and output while capturing stderr (bash %p)",
  async (shell) => {
    const failing = await runSuiteTail(7, "none", shell);
    expect(failing.code).toBe(7);
    expect(failing.stdout).toBe("suite-out\n");
    expect(failing.stderr).toBe("HELPER_TIMING_JSON {}\nsuite-err\n");
    expect(failing.log).toBe("HELPER_TIMING_JSON {}\nsuite-err\n");
    expect(failing.env).toBe("1\n");

    const passing = await runSuiteTail(0, "none", shell);
    expect(passing.code).toBe(0);
    expect(passing.log).toContain("HELPER_TIMING_JSON {}");
  },
);

// Kills: a capture failure (log path unusable, directory uncreatable, tee and its fallback exiting non-zero) failing a passing suite, replacing a failing one's status, or swallowing stderr.
test.each(
  shellModes.flatMap((shell) =>
    (["directory-is-file", "log-is-directory", "capture-exits-non-zero"] as const).map(
      (sabotage) => [sabotage, shell] as const,
    ),
  ),
)(
  "the suite's exit status survives a capture that cannot write (%s, bash %p)",
  async (sabotage, shell) => {
    const passing = await runSuiteTail(0, sabotage, shell);
    expect(passing.code).toBe(0);
    expect(passing.stdout).toBe("suite-out\n");
    expect(passing.stderr).toContain("suite-err\n");
    expect(passing.stderr).toContain("HELPER_TIMING_JSON {}\n");
    expect(passing.env).toBe("1\n");
    const failing = await runSuiteTail(7, sabotage, shell);
    expect(failing.code).toBe(7);
    expect(failing.stderr).toContain("suite-err\n");
  },
);
