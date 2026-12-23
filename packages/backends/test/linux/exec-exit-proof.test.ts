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

/** A runner that reports the given status for the workload exec and records each request. */
function execStatus(status: number | undefined, requests: CommandRequest[] = []) {
  return async (request: CommandRequest): Promise<CommandResult> => {
    requests.push(request);
    const result = await runPodmanProcess(request);
    return status === undefined || !request.argv.includes("setsid")
      ? result
      : { ...result, code: status };
  };
}

// Kills: treating Podman's own failure statuses, a negative or a signal status as the workload's
// confirmed exit, which would admit workspace sync before the stop is proven.
test.each([
  [124, "resolved"],
  [125, "invocation is running"],
  [127, "invocation is running"],
  [137, "invocation is running"],
  [-1, "invocation is running"],
] as const)("workspace sync after exec status %d: %s", async (status, outcome) => {
  const state = await harness({ workspaceSync: true, internals: { run: execStatus(status) } });
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    expect((await state.backend.spawnIn(args)).code).toBe(status);
    expect(await rejectionReason(applier.removeEntries(["old"]))).toContain(outcome);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: stopping a workload exec's Podman client with SIGTERM alone, which a client can ignore.
test("a workload exec's client stop escalates to SIGKILL", async () => {
  const requests: CommandRequest[] = [];
  const state = await harness({ internals: { run: execStatus(undefined, requests) } });
  try {
    await open(state);
    await state.backend.spawnIn(args);
    const exec = requests.filter((request) => request.argv.includes("setsid"));
    expect(exec.map((request) => request.escalateKill)).toEqual([true]);
  } finally {
    await cleanup(state.root);
  }
});
