#!/usr/bin/env bun
// `bun run check:ci`: replays the `run` steps of the CI workflows, in order, so
// a local green means a CI green. Steps are read from the workflow files, not
// copied here, so the two cannot drift. Steps whose name starts with
// "provision" install a CI tool (for example Gitleaks) and are skipped: locally
// that tool must already be on PATH. It refuses to start under a Bun other
// than the packageManager pin.
import { join } from "node:path";

import { assertPinnedBun } from "./bun-version.js";
import { runInherit } from "./run.js";

export const WORKFLOWS = [".github/workflows/check.yml", ".github/workflows/security.yml"];

export interface Step {
  readonly name: string;
  readonly run: string;
  readonly condition?: string;
}

export type RunnerOS = "Linux" | "macOS" | "Windows";

function localRunnerOS(): RunnerOS {
  if (process.platform === "linux") return "Linux";
  if (process.platform === "darwin") return "macOS";
  if (process.platform === "win32") return "Windows";
  throw new Error("check:ci cannot identify the local runner OS");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stepsOf(job: unknown): Step[] {
  if (!isRecord(job) || !Array.isArray(job["steps"])) {
    throw new Error("workflow job has no steps list");
  }
  const steps: Step[] = [];
  for (const step of job["steps"] as unknown[]) {
    if (!isRecord(step) || typeof step["run"] !== "string") {
      continue;
    }
    const name = typeof step["name"] === "string" ? step["name"] : step["run"];
    const condition = step["if"];
    if (condition !== undefined && typeof condition !== "string")
      throw new Error("workflow step has an unsupported condition");
    steps.push({ name, run: step["run"], ...(condition === undefined ? {} : { condition }) });
  }
  return steps;
}

function conditionMatches(condition: string, runnerOS: RunnerOS): boolean {
  const trimmed = condition.trim();
  let osExpression = trimmed;
  if (trimmed.startsWith("always()")) {
    const rest = trimmed.slice("always()".length).trimStart();
    if (rest.startsWith("&&")) osExpression = rest.slice(2).trimStart();
  }
  const match = /^runner\.os\s*(!=|==)\s*['"](Linux|macOS|Windows)['"]$/.exec(osExpression);
  if (match === null) throw new Error(`check:ci cannot evaluate workflow condition: ${condition}`);
  const operator = match[1];
  const conditionOS = match[2];
  if (operator === undefined || conditionOS === undefined)
    throw new Error("check:ci cannot evaluate workflow condition");
  return operator === "==" ? runnerOS === conditionOS : runnerOS !== conditionOS;
}

export function selectSteps(workflow: unknown, runnerOS: RunnerOS): Step[] {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    throw new Error("workflow has no jobs");
  }
  return Object.values(workflow["jobs"])
    .flatMap((job) => stepsOf(job))
    .filter((step) => !step.name.startsWith("provision"))
    .filter((step) => step.condition === undefined || conditionMatches(step.condition, runnerOS));
}

export async function loadSteps(
  root: string = process.cwd(),
  runnerOS: RunnerOS = localRunnerOS(),
): Promise<Step[]> {
  const steps: Step[] = [];
  for (const path of WORKFLOWS) {
    const text = await Bun.file(join(root, path)).text();
    steps.push(...selectSteps(Bun.YAML.parse(text), runnerOS));
  }
  return steps;
}

async function main(): Promise<void> {
  await assertPinnedBun(process.cwd());
  for (const step of await loadSteps()) {
    console.error(`check:ci: ${step.name}`);
    const code = await runInherit(["bash", "-euo", "pipefail", "-c", step.run]);
    if (code !== 0) {
      console.error(`check:ci: FAILED at "${step.name}" (exit ${String(code)})`);
      process.exit(code);
    }
  }
  console.error("check:ci: all steps passed");
}

if (import.meta.main) {
  await main();
}
