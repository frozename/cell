import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  SCRATCH_CHECK_NAME,
} from "#linux-backend";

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

/** A runner that holds the lease's first scratch check, so an exec waits pending behind it. */
function holdScratch(): {
  readonly entered: Promise<undefined>;
  readonly release: () => void;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
} {
  const entered = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  let held = false;
  return {
    entered: entered.promise,
    release: (): void => {
      gate.resolve(undefined);
    },
    run: async (request): Promise<CommandResult> => {
      const result = await runPodmanProcess(request);
      if (held || request.argv.at(-1) !== SCRATCH_CHECK_NAME) return result;
      held = true;
      entered.resolve(undefined);
      await gate.promise;
      return result;
    },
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

// Kills: admitting workspace sync while an exec waits for the scratch proof to launch, which lets
// the exec start in a workspace the sync is still writing.
test("workspace sync refuses while an exec is pending", async () => {
  const scratch = holdScratch();
  const state = await harness({ workspaceSync: true, internals: { run: scratch.run } });
  let pending: Promise<CommandResult> | undefined;
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    await scratch.entered;
    pending = state.backend.spawnIn(args);
    expect(await rejectionReason(applier.removeEntries(["old"]))).toContain(
      "invocation is running",
    );
    scratch.release();
    expect((await pending).code).toBe(0);
  } finally {
    scratch.release();
    await pending?.catch(() => undefined);
    await cleanup(state.root);
  }
});

// Kills: a lease spawn's backend backstop that only logs, leaving the workload running after its
// Podman client outlived the executor's deadline.
test("a lease spawn's backend backstop stops the invocation", async () => {
  const state = await harness({ delaySeconds: 10 });
  try {
    const unit = await open(state);
    const child = await unit.spawn({
      ...args,
      argv: ["sleep-long"],
      stdin: new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.close();
        },
      }),
    });
    expect(await child.exited).toMatchObject({ rc: 124 });
    expect(await readFile(state.argvLog, "utf8")).toContain("cgroup.kill");
  } finally {
    await cleanup(state.root);
  }
}, 20_000);

// Kills: a direct exec whose output a descendant still holds after the client exits, and that
// returns at the host drain bound without stopping the invocation that descendant belongs to.
test("a direct exec stops its invocation when the host drain bound closes the output", async () => {
  const state = await harness({ backgroundWriter: true });
  try {
    await open(state);
    const result = await state.backend.spawnIn({ ...args, argv: ["returns-first"] });
    expect(result).toMatchObject({ code: 0, timedOut: false });
    expect(await readFile(state.argvLog, "utf8")).toContain("cgroup.kill");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: taking a zero status from a client whose caller aborted as the workload's confirmed exit,
// which would admit workspace sync before the aborted invocation is proven stopped.
test("workspace sync stays refused after an exec whose caller aborted", async () => {
  const caller = new AbortController();
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    const result = await runPodmanProcess(request);
    if (request.argv.includes("setsid")) caller.abort();
    return result;
  };
  const state = await harness({ workspaceSync: true, internals: { run } });
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    expect(await state.backend.spawnIn({ ...args, signal: caller.signal })).toMatchObject({
      code: 0,
      timedOut: false,
    });
    expect(await rejectionReason(applier.removeEntries(["old"]))).toContain(
      "invocation is running",
    );
  } finally {
    await cleanup(state.root);
  }
});
