import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import { cleanup, harness, limits, rejectionReason } from "./harness.js";

const leaseId = "exec-exit-proof";
const args = {
  leaseId,
  execId: "invocation",
  argv: ["tool"] as const,
  cwd: ".",
  env: { CI: "1" },
  stdin: null,
  limits,
  signal: new AbortController().signal,
};

type State = Awaited<ReturnType<typeof harness>>;

async function open({ backend, root }: State): ReturnType<State["backend"]["createLease"]> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  return await backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
}

/** A runner that patches the workload exec's result and records each request. */
function execResult(patch: Partial<CommandResult>, requests: CommandRequest[] = []) {
  return async (request: CommandRequest): Promise<CommandResult> => {
    requests.push(request);
    const result = await runPodmanProcess(request);
    return request.argv.includes("setsid") ? { ...result, ...patch } : result;
  };
}

// Kills: treating Podman's own failure statuses, a negative or a signal status, or a timed-out
// client as the workload's confirmed exit, which would admit workspace sync before a proven stop.
test.each([
  [{ code: 124 }, "resolved"],
  [{ code: 125 }, "invocation is running"],
  [{ code: 127 }, "invocation is running"],
  [{ code: 137 }, "invocation is running"],
  [{ code: -1 }, "invocation is running"],
  [{ code: 0, timedOut: true }, "invocation is running"],
] as const)("workspace sync after exec result %j: %s", async (patch, outcome) => {
  const state = await harness({ workspaceSync: true, internals: { run: execResult(patch) } });
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    expect((await state.backend.spawnIn(args)).code).toBe(patch.code);
    expect(await rejectionReason(applier.removeEntries(["old"]))).toContain(outcome);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: stopping a workload exec's Podman client with SIGTERM alone, which a client can ignore.
test("a workload exec's client stop escalates to SIGKILL", async () => {
  const requests: CommandRequest[] = [];
  const state = await harness({ internals: { run: execResult({}, requests) } });
  try {
    await open(state);
    await state.backend.spawnIn(args);
    const exec = requests.filter((request) => request.argv.includes("setsid"));
    expect(exec.map((request) => request.escalateKill)).toEqual([true]);
  } finally {
    await cleanup(state.root);
  }
});
