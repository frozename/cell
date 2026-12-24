import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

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

const leaseId = "exec-teardown";
/**
 * The client is stopped at its deadline whether or not the placement has finished, so a deadline
 * far beyond the placement's own keeps these tests from depending on how fast a loaded host
 * places the exec.
 */
const args = {
  leaseId,
  execId: "invocation",
  argv: ["tool"] as const,
  cwd: ".",
  env: {},
  stdin: null,
  limits: { ...limits, timeoutS: 30 },
  signal: new AbortController().signal,
};
/** A gated exec that runs until the test writes the release file, well inside its own deadline. */
const longExec = { ...args, argv: ["sleep-long"] as const };

type State = Awaited<ReturnType<typeof harness>>;
type Run = (request: CommandRequest) => Promise<CommandResult>;

/**
 * Opens the lease. These tests check what follows a placement, so the fake waits for it however
 * long a loaded host takes; one the fake fails keeps the fake's bound.
 */
async function open({ backend, root }: State): ReturnType<State["backend"]["createLease"]> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(root, PLACEMENT_WAIT), "");
  return await backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
}

/** The fake Podman's workload exec, as opposed to the management and scratch commands. */
function isWorkloadExec(request: CommandRequest): boolean {
  return request.argv.includes("setsid");
}

/** A runner that hands each workload exec's real result to `after`, which may hold or fail it. */
function afterWorkload(after: (result: CommandResult) => Promise<CommandResult>): Run {
  return async (request) => {
    const result = await runPodmanProcess(request);
    return isWorkloadExec(request) ? await after(result) : result;
  };
}

/** A runner that records, when each workload exec's client exits, whether it had been aborted. */
function abortedAtExit(record: boolean[]): Run {
  return async (request) => {
    if (!isWorkloadExec(request)) return await runPodmanProcess(request);
    return await runPodmanProcess({
      ...request,
      onExit: (): void => {
        record.push(request.signal?.aborted === true);
        request.onExit?.();
      },
    });
  };
}

/** A runner that holds the first workload exec's cleanup after its client exits until resumed. */
function holdFirstCleanup(): {
  readonly exited: Promise<undefined>;
  readonly resume: () => void;
  readonly run: Run;
} {
  const exited = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  let held = false;
  return {
    exited: exited.promise,
    resume: (): void => {
      resume.resolve(undefined);
    },
    run: async (request): Promise<CommandResult> => {
      if (!isWorkloadExec(request) || held) return await runPodmanProcess(request);
      held = true;
      return await runPodmanProcess({
        ...request,
        afterExit: async (): Promise<void> => {
          exited.resolve(undefined);
          await resume.promise;
          await request.afterExit?.();
        },
      });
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

// Kills: leaving a direct invocation marked running once its client has exited, which keeps
// workspace sync refused until the result is collected even after its leaf is proven empty.
test("workspace sync is admitted after the client exits and its empty leaf is reclaimed", async () => {
  const resume = Promise.withResolvers<undefined>();
  const collected = Promise.withResolvers<undefined>();
  const run = afterWorkload(async (result) => {
    collected.resolve(undefined);
    await resume.promise;
    return result;
  });
  const state = await harness({ workspaceSync: true, internals: { run } });
  let pending: Promise<CommandResult> | undefined;
  try {
    const applier = (await open(state)).workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    await writeFile(join(state.root, "empty-on-exit"), "");
    pending = state.backend.spawnIn(args);
    await collected.promise;
    const sync = (): Promise<string> => rejectionReason(applier.removeEntries(["old"]));
    expect(await admittedWithin(sync, 2_000)).toBe("resolved");
    resume.resolve(undefined);
    expect((await pending).code).toBe(0);
  } finally {
    resume.resolve(undefined);
    await pending?.catch(() => undefined);
    await cleanup(state.root);
  }
});

// Kills: a placement failure that does not abort the direct exec's own Podman client, or a
// request that does not carry the client's abort signal, either of which leaves the client
// running outside its leaf until it exits on its own. The exec's deadline is far off, so only the
// placement failure can stop the client before the fake gives up waiting for its leaf.
test("a failed placement aborts the direct exec's client before it exits", async () => {
  const aborted: boolean[] = [];
  const state = await harness({ internals: { run: abortedAtExit(aborted) } });
  try {
    await open(state);
    await writeFile(join(state.root, "fail-placement"), "");
    expect(await rejectionReason(state.backend.spawnIn(args))).toContain(
      "invocation placement unavailable",
    );
    expect(aborted).toEqual([true]);
  } finally {
    await cleanup(state.root);
  }
});

/** Reads both output streams to the end and returns how `exited` settled. */
async function settled(child: {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<unknown>;
}): Promise<string> {
  const [, , outcome] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    rejectionReason(child.exited),
  ]);
  return outcome;
}

// Kills: settling a streamed exec on its client's exit before its placement settles, which reports
// the exit of a workload whose placement failed as its result.
test("a streamed exec whose placement fails rejects with the placement failure", async () => {
  const state = await harness();
  try {
    await open(state);
    await writeFile(join(state.root, "fail-placement"), "");
    expect(await settled(await state.backend.spawnInStream(args))).toContain(
      "invocation placement unavailable",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: settling a lease spawn on its client's exit before its placement settles, which reports
// the exit of a workload whose placement failed to the executor as its result.
test("a lease spawn whose placement fails rejects with the placement failure", async () => {
  const state = await harness();
  try {
    const unit = await open(state);
    await writeFile(join(state.root, "fail-placement"), "");
    const stdin = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.close();
      },
    });
    expect(await settled(await unit.spawn({ ...args, stdin }))).toContain(
      "invocation placement unavailable",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: not recording a placed direct exec's client for teardown, so a reap cannot abort a client
// that outlives the unit stop, and the restart refuses to proceed.
test("a reap aborts a placed direct exec's client and restarts the unit", async () => {
  const state = await harness({ sleepLongGate: true });
  let pending: Promise<CommandResult> | undefined;
  try {
    await open(state);
    pending = state.backend.spawnIn(longExec);
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await rejectionReason(state.backend.reap(leaseId))).toBe("resolved");
    expect((await pending).code).not.toBe(0);
  } finally {
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await pending?.catch(() => undefined);
    await cleanup(state.root);
  }
});

// Kills: a direct exec whose cleanup could not be proven that leaves its lease serving execs.
test("a direct exec whose cleanup could not be proven retires the lease", async () => {
  let failures = 0;
  const run = afterWorkload((result) => {
    failures += 1;
    if (failures > 1) return Promise.resolve(result);
    return Promise.reject(
      new Error("slot must be retired: command cleanup could not be proven: deadline expired"),
    );
  });
  const state = await harness({ internals: { run } });
  try {
    await open(state);
    expect(await rejectionReason(state.backend.spawnIn(args))).toContain("deadline expired");
    expect(await rejectionReason(state.backend.spawnIn({ ...args, execId: "next" }))).toContain(
      "slot must be retired: lease cleanup could not be proven",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: freeing the id of a launched invocation whose run failed before its client was seen to
// exit, so a later kill of that exec finds nothing to stop and reports success on a lease whose
// cleanup could not be proven. The deadline stop is refused because another exec retired the lease.
test("a kill of an exec whose deadline stop was refused reports the retired lease", async () => {
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    const result = await runPodmanProcess(request);
    if (isWorkloadExec(request) && request.argv.includes("tool"))
      throw new Error(
        "slot must be retired: command cleanup could not be proven: deadline expired",
      );
    return result;
  };
  const state = await harness({ sleepLongGate: true, internals: { run } });
  const execId = "deadline";
  let pending: Promise<string> | undefined;
  try {
    const unit = await open(state);
    // The deadline must come after the second exec below has retired the lease, and each exec
    // first waits for its placement.
    const exec = { ...longExec, execId, limits: { ...limits, timeoutS: 8 } };
    pending = rejectionReason(state.backend.spawnIn(exec));
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await rejectionReason(state.backend.spawnIn(args))).toContain("deadline expired");
    expect(await pending).toContain("lease cleanup could not be proven");
    expect(await rejectionReason(unit.kill(execId))).toContain("slot must be retired");
  } finally {
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await pending;
    await cleanup(state.root);
  }
}, 20_000);

// Kills: stopping the invocation of an aborted exec that failed in a lease already retired, a stop
// that can only be refused and that replaces the exec's own error with the refusal.
test("an aborted exec that fails in a retired lease reports its own error", async () => {
  const caller = new AbortController();
  const resume = Promise.withResolvers<undefined>();
  const run = afterWorkload(async () => {
    await resume.promise;
    caller.abort();
    throw new Error("exec client failed");
  });
  const state = await harness({ sleepLongGate: true, removeFailure: true, internals: { run } });
  let pending: Promise<string> | undefined;
  try {
    await open(state);
    pending = rejectionReason(state.backend.spawnIn({ ...longExec, signal: caller.signal }));
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await rejectionReason(state.backend.releaseUnit(leaseId))).toContain(
      "slot must be retired",
    );
    resume.resolve(undefined);
    expect(await pending).toBe("Error: exec client failed");
  } finally {
    resume.resolve(undefined);
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await pending;
    await cleanup(state.root);
  }
});

// Kills: leaving an aborted direct exec's invocation unstopped when its run fails, since only the
// stop that the failure triggers proves the aborted workload gone.
test("an aborted direct exec whose run fails stops its invocation", async () => {
  const caller = new AbortController();
  const run = afterWorkload(() => {
    caller.abort();
    return Promise.reject(new Error("exec client failed"));
  });
  const state = await harness({ internals: { run } });
  try {
    await open(state);
    expect(await rejectionReason(state.backend.spawnIn({ ...args, signal: caller.signal }))).toBe(
      "Error: exec client failed",
    );
    expect(await readFile(state.argvLog, "utf8")).toContain("cgroup.kill");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a late cleanup that stops an invocation its lease no longer owns, which after a release
// and a new create stops the replacement's invocation that reuses the exec id.
test("a released invocation's late cleanup leaves the replacement's invocation alone", async () => {
  const caller = new AbortController();
  const held = holdFirstCleanup();
  const state = await harness({ sleepLongGate: true, internals: { run: held.run } });
  let old: Promise<CommandResult> | undefined;
  let replacement: Promise<CommandResult> | undefined;
  try {
    await open(state);
    old = state.backend.spawnIn({ ...args, signal: caller.signal });
    await held.exited;
    caller.abort();
    await state.backend.releaseUnit(leaseId);
    await open(state);
    replacement = state.backend.spawnIn(longExec);
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    held.resume();
    expect((await old).code).toBe(0);
    expect(await readFile(state.argvLog, "utf8")).not.toContain("cgroup.kill");
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    expect((await replacement).code).toBe(0);
  } finally {
    held.resume();
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await old?.catch(() => undefined);
    await replacement?.catch(() => undefined);
    await cleanup(state.root);
  }
}, 20_000);

// Kills: a whole-lease stop through the handle of a lease that was released and created again,
// which closes that old handle as if its own lease were being released.
test("a whole-lease stop through a replaced lease's handle changes nothing", async () => {
  const state = await harness();
  try {
    const old = await open(state);
    await state.backend.releaseUnit(leaseId);
    await open(state);
    await old.kill();
    expect(await rejectionReason(old.kill())).toBe("resolved");
    expect((await state.backend.spawnIn(args)).code).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});
