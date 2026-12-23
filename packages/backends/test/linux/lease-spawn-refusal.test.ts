import type { IsolationSpawnOptions, IsolationUnit } from "@cell/executor";

import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import { duringEnvWrite } from "./env-write.js";
import { cleanup, harness, limits, rejectionReason } from "./harness.js";
import { PLACEMENT_WAIT } from "./invocation-fixture.js";

const leaseId = "lease-spawn-refusal";
type State = Awaited<ReturnType<typeof harness>>;

async function open({ backend, root }: State): Promise<IsolationUnit> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(root, PLACEMENT_WAIT), "");
  return await backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
}

/** A lease spawn with a client environment, so preparing it writes an env file. */
function spawnOptions(signal: AbortSignal): IsolationSpawnOptions {
  return {
    execId: "lease-spawn",
    argv: ["tool"],
    cwd: ".",
    env: { CI: "1" },
    stdin: new ReadableStream({
      start(controller): void {
        controller.close();
      },
    }),
    limits,
    signal,
  };
}

/** A runner whose workload execs fail as commands whose cleanup could not be proven. */
async function unprovenWorkload(request: CommandRequest): Promise<CommandResult> {
  const result = await runPodmanProcess(request);
  if (request.argv.includes("setsid"))
    throw new Error("slot must be retired: command cleanup could not be proven: deadline expired");
  return result;
}

// Kills: dropping the open check after a lease spawn's preparation, so a handle closed while the
// env file is written reports the cancelled launch instead of the closed lease.
test("a lease spawn whose handle closes during preparation reports the closed lease", async () => {
  const state = await harness();
  const releases: Promise<void>[] = [];
  let write: { mockRestore: () => void } | undefined;
  try {
    const unit = await open(state);
    write = duringEnvWrite(join(state.root, "exec-env"), () => {
      releases.push(unit.cleanup());
    });
    const spawn = rejectionReason(unit.spawn(spawnOptions(new AbortController().signal)));
    expect(await spawn).toBe("Error: isolation lease is closed");
    expect(releases).toHaveLength(1);
    await Promise.all(releases);
    expect(await Bun.file(state.argvLog).text()).not.toContain("\ntool\n");
  } finally {
    write?.mockRestore();
    await cleanup(state.root);
  }
});

// Kills: dropping the aborted-request check before a lease spawn's launch, so a spawn aborted
// while another exec retired the lease reports the retirement instead of its own cancellation.
test("a lease spawn aborted during preparation reports its cancellation", async () => {
  const state = await harness({ internals: { run: unprovenWorkload } });
  const abort = new AbortController();
  const direct = {
    leaseId,
    execId: "direct",
    argv: ["tool"] as const,
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal: new AbortController().signal,
  };
  const retirements: string[] = [];
  const write = duringEnvWrite(join(state.root, "exec-env"), async () => {
    abort.abort();
    retirements.push(await rejectionReason(state.backend.spawnIn(direct)));
  });
  try {
    const unit = await open(state);
    const spawn = rejectionReason(unit.spawn(spawnOptions(abort.signal)));
    expect(await spawn).toBe("Error: invocation cancelled before launch");
    expect(retirements).toEqual([
      "Error: slot must be retired: command cleanup could not be proven: deadline expired",
    ]);
    expect(await rejectionReason(state.backend.spawnIn({ ...direct, execId: "next" }))).toBe(
      "Error: slot must be retired: lease cleanup could not be proven",
    );
  } finally {
    write.mockRestore();
    await cleanup(state.root);
  }
});
