import { expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { kill } from "node:process";

import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  SCRATCH_CHECK_NAME,
} from "#linux-backend";

import {
  argumentLogged,
  cleanup,
  harness,
  limits,
  rejectionReason,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";
import { PLACEMENT_WAIT } from "./invocation-fixture.js";

const leaseId = "exec-exit-proof";
/**
 * The client is stopped at its deadline whether or not the placement has finished, so a deadline
 * far beyond the placement's own keeps these tests from depending on how fast a loaded host
 * places the exec. The backstop test sets its own, shorter one.
 */
const args = {
  leaseId,
  execId: "invocation",
  argv: ["tool"] as const,
  cwd: ".",
  env: { CI: "1" },
  stdin: null,
  limits: { ...limits, timeoutS: 30 },
  signal: new AbortController().signal,
};

type State = Awaited<ReturnType<typeof harness>>;

/**
 * Opens the lease. Every exec here is placed, and these tests check what follows the placement,
 * so the fake waits for it however long a loaded host takes.
 */
async function open({ backend, root }: State): ReturnType<State["backend"]["createLease"]> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(root, PLACEMENT_WAIT), "");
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

/** Retries a workspace sync until it is admitted or `ms` pass, and returns the last outcome. */
async function admittedWithin(sync: () => Promise<string>, ms: number): Promise<string> {
  const deadline = Date.now() + ms;
  let outcome = await sync();
  while (outcome !== "resolved" && Date.now() < deadline) {
    await Bun.sleep(20);
    outcome = await sync();
  }
  return outcome;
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

// Kills: a complete inspection that does not check for a pending or launched invocation first. Its
// rows would come from a workspace an exec can still change, and an exec launched while it holds
// the workspace gate would run against it.
test("the complete inspection refuses while an exec is pending or launched", async () => {
  const scratch = holdScratch();
  const state = await harness({
    workspaceSync: true,
    sleepLongGate: true,
    internals: { run: scratch.run },
  });
  let running: Promise<CommandResult> | undefined;
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    const inspect = applier?.inspectComplete?.bind(applier);
    if (inspect === undefined) throw new Error("expected a complete workspace inspector");
    const outcome = (): Promise<string> => rejectionReason(inspect(args.signal));
    await scratch.entered;
    running = state.backend.spawnIn({ ...args, argv: ["sleep-long"] });
    expect(await outcome()).toContain("invocation is running");
    scratch.release();
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await outcome()).toContain("invocation is running");
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    expect((await running).code).toBe(0);
    expect(await outcome()).toBe("resolved");
  } finally {
    scratch.release();
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await running?.catch(() => undefined);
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
      // The backstop fires a second after this deadline, after the placement's own deadline.
      limits: { ...limits, timeoutS: 3 },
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

// Kills: a workspace sync check that never retries reclaiming an interrupted invocation's leaf,
// which keeps sync refused after the workload has finished on its own.
test("workspace sync is admitted once an interrupted invocation's leaf empties", async () => {
  const state = await harness({
    workspaceSync: true,
    internals: { run: execResult({ code: 137 }) },
  });
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    const sync = (): Promise<string> => rejectionReason(applier.removeEntries(["old"]));
    expect((await state.backend.spawnIn(args)).code).toBe(137);
    expect(await sync()).toContain("invocation is running");
    const leaves = join(state.root, "invocation-leaves");
    const [leaf] = await readdir(leaves);
    if (leaf === undefined) throw new Error("expected the invocation's leaf");
    await writeFile(join(leaves, leaf, "events"), "populated 0\n");
    expect(await admittedWithin(sync, 2_000)).toBe("resolved");
    expect(await readdir(leaves)).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});

/**
 * The fake Podman client of the one gated exec that is running. The fake records the client under
 * its own PID, with its leaf in the command line, and its conmon under that PID plus 1000000.
 */
async function runningClient(root: string): Promise<number> {
  const proc = join(root, "invocation-proc");
  const clients: number[] = [];
  for (const name of await readdir(proc)) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid >= 1_000_000) continue;
    if ((await readFile(join(proc, name, "cmdline"), "utf8")).includes("invoke-"))
      clients.push(pid);
  }
  const [client, ...others] = clients;
  if (client === undefined || others.length > 0)
    throw new Error(`expected one client: ${String(clients)}`);
  return client;
}

// Kills: releasing the workspace gate after any lease spawn exit, so a spawn whose Podman client
// was killed admits workspace sync before its invocation is proven stopped.
test("workspace sync stays refused after a lease spawn whose client was killed", async () => {
  const state = await harness({ workspaceSync: true, sleepLongGate: true });
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    const child = await unit.spawn({
      ...args,
      argv: ["sleep-long"],
      stdin: new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.close();
        },
      }),
    });
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    kill(await runningClient(state.root), "SIGKILL");
    expect(await child.exited).toMatchObject({ rc: 137 });
    expect(await rejectionReason(applier.removeEntries(["old"]))).toContain(
      "invocation is running",
    );
  } finally {
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await cleanup(state.root);
  }
});
