import { expect, spyOn, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  ContainerLifecycle,
  LeaseTeardown,
  safeLeaseName,
  SCRATCH_CHECK_NAME,
  type SpawnInArgs,
} from "#linux-backend";
import { WorkspaceBatchGate } from "#linux-workspace-applier";

import { eagerOnlyMarks } from "./eager-only-marks.js";
import { cleanup, harness, image, limits } from "./harness.js";

const leaseId = "supersede-lease";
const encoder = new TextEncoder();

const execArgs: SpawnInArgs = {
  leaseId,
  execId: "first",
  argv: ["tool"],
  cwd: ".",
  env: {},
  stdin: null,
  limits,
  signal: new AbortController().signal,
};

/**
 * Sourced by the fake Podman before it handles a call. The lease's first scratch check passes;
 * every later one is held the way Podman 4.9.3 holds an exec whose unit is removed: until the
 * removal, then about 5 s more for an exit file that never appears. Each held check records its
 * pid, and the fake `podman rm` records any held check still running when the removal starts.
 */
function holdHook(root: string, callLog: string, ignoreTerm: boolean): string {
  return `case "$*" in
  *' ${SCRATCH_CHECK_NAME}')
    if [ -f '${root}/first-check-seen' ]; then
      ${ignoreTerm ? "trap '' TERM" : ":"}
      printf '%s\\n' "$$" >> '${root}/scratch-held'
      while [ ! -f '${root}/unit-removed' ]; do /bin/sleep 0.01; done
      /bin/sleep 5
      printf '%s' 'container has already been removed' >&2
      exit 255
    fi
    : > '${root}/first-check-seen' ;;
  *' rm --force '*)
    for held in $(/bin/cat '${root}/scratch-held' 2>/dev/null); do
      if kill -0 "$held" 2>/dev/null; then printf '%s\\n' scratch-check-running >> '${callLog}'; fi
    done
    : > '${root}/unit-removed' ;;
esac
`;
}

async function heldChecks(root: string): Promise<string[]> {
  const text = await readFile(join(root, "scratch-held"), "utf8").catch(() => "");
  return text.split("\n").filter((pid) => pid !== "");
}

/** Waits up to five seconds for the fake to hold a scratch check, so it is in flight. */
async function checkHeld(root: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while ((await heldChecks(root)).length === 0 && Date.now() < deadline) await Bun.sleep(10);
  expect(await heldChecks(root)).toHaveLength(1);
}

/** The held checks whose process is still alive. */
async function runningChecks(root: string): Promise<string[]> {
  const running: string[] = [];
  for (const pid of await heldChecks(root)) {
    const probe = Bun.spawn({
      cmd: ["/bin/sh", "-c", 'kill -0 "$1" 2>/dev/null', "sh", pid],
      stdout: "ignore",
      stderr: "ignore",
    });
    if ((await probe.exited) === 0) running.push(pid);
  }
  return running;
}

/**
 * Runs one exec in a whole-unit lease, which reaps the unit and starts its scratch check, then
 * releases the lease while the fake holds that check.
 */
async function releaseDuringCheck(ignoreTerm: boolean): Promise<{
  readonly elapsedMs: number;
  readonly log: string;
  readonly running: string[];
}> {
  const state = await harness();
  try {
    const workspaceRoot = join(state.root, "workspaces", leaseId);
    await mkdir(workspaceRoot, { recursive: true });
    const hook = holdHook(state.root, state.callLog, ignoreTerm);
    await writeFile(join(state.root, "podman-hook"), hook);
    await state.backend.createLease({ leaseId, kind: "check", limits, workspaceRoot });
    expect((await state.backend.spawnIn(execArgs)).code).toBe(0);
    await checkHeld(state.root);
    const started = performance.now();
    await state.backend.releaseUnit(leaseId);
    const elapsedMs = performance.now() - started;
    const log = await readFile(state.callLog, "utf8");
    return { elapsedMs, log, running: await runningChecks(state.root) };
  } finally {
    await cleanup(state.root);
  }
}

// Kills: removing a reaped unit while its scratch check still runs, which leaves the check's
// podman exec waiting about 5 s on a removed unit, or a release that waits that check out.
test("a release right after an exec stops the reaped unit's scratch check before podman rm", async () => {
  const released = await releaseDuringCheck(false);
  expect(released.log).toContain("\nrm\n--force\n");
  expect(released.log).not.toContain("scratch-check-running");
  expect(released.running).toEqual([]);
  // Waiting the check out takes its 10 s deadline; a superseded check ends at once.
  expect(released.elapsedMs).toBeLessThan(5_000);
}, 20_000);

// Kills: superseding a scratch check with SIGTERM alone, which a podman exec that ignores it
// outlives, or a bound shorter than the grace before SIGKILL.
test("a scratch check that ignores SIGTERM is killed before podman rm", async () => {
  const released = await releaseDuringCheck(true);
  expect(released.log).not.toContain("scratch-check-running");
  expect(released.running).toEqual([]);
  expect(released.elapsedMs).toBeGreaterThanOrEqual(900);
}, 20_000);

function result(patch: Partial<CommandResult> = {}): CommandResult {
  return {
    code: 0,
    stdout: encoder.encode(""),
    stderr: encoder.encode(""),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...patch,
  };
}

const proven = [
  "1 0 0:1 / / ro,nosuid,nodev - overlay overlay rw",
  "2 1 0:2 / /tmp rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw",
  "3 1 0:3 / /home/sandbox rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw",
  "cell-scratch-section",
  "Filesystem 1B-blocks Used Available Use% Mounted on",
  "cell-scratch-section",
  "Filesystem Inodes IUsed IFree IUse% Mounted on",
  "cell-scratch-section",
  "/tmp 1777 1000 1000",
  "/home/sandbox 700 1000 1000",
  "",
].join("\n");

/** A lifecycle whose Podman is the given in-process fake. */
function fakeLifecycle(
  run: (request: CommandRequest) => Promise<CommandResult>,
): ContainerLifecycle {
  return new ContainerLifecycle({
    base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
    run,
    dependencyRoot: "/state/dependencies",
    uncreatedLeases: eagerOnlyMarks,
    cgroupParentSlice: undefined,
    kinds: new Map(),
    invocations: new Map(),
    suspended: new Set(),
    managedViews: new Map(),
    retiredLeases: new Set(),
    teardown: new LeaseTeardown(),
    workspaceGate: new WorkspaceBatchGate(),
    cancelWorkspaceBatch: (): Promise<void> => Promise.resolve(),
  });
}

/** Creates the lease's unit and starts it, with its first scratch check proven. */
async function startProven(lifecycle: ContainerLifecycle): Promise<void> {
  await lifecycle.create({ leaseId, kind: "check", limits, image }, "/state/workspaces/x");
  await lifecycle.start(leaseId);
  await lifecycle.assertScratchProven(leaseId);
}

/** The Podman subcommand of a call, with a scratch check named as such. */
function command(request: CommandRequest): string {
  return request.argv.at(-1) === SCRATCH_CHECK_NAME ? "scratch-check" : (request.argv[0] ?? "");
}

const SUPERSEDE_TIMEOUT =
  "a superseded scratch check exec did not exit within 2000 ms; removing its unit anyway";

// Kills: a release that hangs on a scratch check exec whose exit is never observed, or one that
// skips the bound and removes the unit at once without saying so, or a superseded check left
// registered, which makes every later removal of the unit wait out the bound again.
test("a scratch check exec that never exits holds one podman rm of its unit for the 2 s bound only", async () => {
  const calls: string[] = [];
  const errors = spyOn(console, "error").mockImplementation((message: unknown) => {
    calls.push(String(message));
  });
  try {
    let stuck = false;
    const lifecycle = fakeLifecycle((request): Promise<CommandResult> => {
      calls.push(command(request));
      if (command(request) !== "scratch-check") return Promise.resolve(result());
      if (!stuck) return Promise.resolve(result({ stdout: encoder.encode(proven) }));
      // An exec client that outlives every signal: its exit is never observed.
      request.trackExit?.(new Promise<number>(() => undefined), 1);
      return new Promise<CommandResult>(() => undefined);
    });
    await startProven(lifecycle);
    stuck = true;
    await lifecycle.reap(leaseId);
    const started = performance.now();
    await lifecycle.release(leaseId);
    const elapsedMs = performance.now() - started;
    expect(lifecycle.hasDependencyLease(leaseId)).toBe(false);
    expect((await lifecycle.remove(safeLeaseName(leaseId))).removed).toBe(true);
    // The release said the bound passed before its rm; the later removal waited for nothing.
    expect(
      calls.filter((call) => ["scratch-check", "rm", SUPERSEDE_TIMEOUT].includes(call)),
    ).toEqual(["scratch-check", "scratch-check", SUPERSEDE_TIMEOUT, "rm", "rm"]);
    expect(elapsedMs).toBeGreaterThanOrEqual(1_900);
    expect(elapsedMs).toBeLessThan(4_000);
  } finally {
    errors.mockRestore();
  }
}, 20_000);

// Kills: a scratch check that a start outside the teardown queue launches while podman rm runs,
// whose exec races the removal, or a removal mark left set once rm settles, on success or failure.
test.each([
  ["succeeds", result()],
  ["fails", result({ code: 125, stderr: encoder.encode("unit is busy") })],
])(
  "a start while podman rm is held launches no scratch check, and once rm %s a start does",
  async (_, removal) => {
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const calls: string[] = [];
      const rm = Promise.withResolvers<CommandResult>();
      const rmHeld = Promise.withResolvers<undefined>();
      const lifecycle = fakeLifecycle((request): Promise<CommandResult> => {
        calls.push(command(request));
        if (command(request) === "scratch-check")
          return Promise.resolve(result({ stdout: encoder.encode(proven) }));
        if (command(request) !== "rm") return Promise.resolve(result());
        rmHeld.resolve(undefined);
        return rm.promise;
      });
      await startProven(lifecycle);
      const removed = lifecycle.remove(safeLeaseName(leaseId));
      await rmHeld.promise;
      await lifecycle.start(leaseId);
      await lifecycle.assertScratchProven(leaseId);
      const whileHeld = calls.slice(calls.lastIndexOf("rm"));
      rm.resolve(removal);
      await removed;
      await lifecycle.start(leaseId);
      await lifecycle.assertScratchProven(leaseId);
      expect(whileHeld).toEqual(["rm", "start"]);
      expect(calls.slice(calls.lastIndexOf("start"))).toEqual(["start", "scratch-check"]);
    } finally {
      errors.mockRestore();
    }
  },
);

// Kills: a removal that supersedes the unit's scratch checks outside its try, which a throw there
// would turn into a release that neither removes the unit nor retires the lease.
test("a removal whose scratch check supersede throws still retires the lease", async () => {
  const errors = spyOn(console, "error").mockImplementation((message: unknown) => {
    if (message === SUPERSEDE_TIMEOUT) throw new Error("the supersede log failed");
  });
  try {
    let stuck = false;
    const lifecycle = fakeLifecycle((request): Promise<CommandResult> => {
      if (command(request) !== "scratch-check") return Promise.resolve(result());
      if (!stuck) return Promise.resolve(result({ stdout: encoder.encode(proven) }));
      request.trackExit?.(new Promise<number>(() => undefined), 1);
      return new Promise<CommandResult>(() => undefined);
    });
    await startProven(lifecycle);
    stuck = true;
    await lifecycle.start(leaseId);
    const released = await lifecycle.release(leaseId).then(
      () => "released",
      (error: unknown) => String(error),
    );
    expect(released).toContain("slot must be retired: the supersede log failed");
    expect(lifecycle.isRetired(leaseId)).toBe(true);
  } finally {
    errors.mockRestore();
  }
}, 10_000);

// Kills: waiting on a superseded check's execs with Promise.all, which one rejected exit ends at
// once, so podman rm races another exec of the check that is still exiting.
test("a rejected exit does not end a removal's wait for the other execs of a superseded check", async () => {
  const events: string[] = [];
  let checks = 0;
  const lifecycle = fakeLifecycle((request): Promise<CommandResult> => {
    events.push(command(request));
    if (command(request) !== "scratch-check") return Promise.resolve(result());
    checks += 1;
    if (checks === 1) return Promise.resolve(result({ stdout: encoder.encode(proven) }));
    if (checks === 2) {
      // Refused while a sync pauses the unit, with an exit the runner could not observe.
      const unknown = Promise.reject(new Error("exit unknown"));
      unknown.catch(() => undefined);
      request.trackExit?.(unknown, 2);
      return Promise.resolve(result({ code: 125, stderr: encoder.encode("container is paused") }));
    }
    // The retry, in flight until superseded, then a moment to exit.
    const exit = new Promise<number>((resolve) => {
      request.signal?.addEventListener("abort", () => {
        setTimeout(() => {
          events.push("exec-exited");
          resolve(143);
        }, 100);
      });
    });
    request.trackExit?.(exit, 3);
    return exit.then((code) => result({ code }));
  });
  await startProven(lifecycle);
  await lifecycle.start(leaseId);
  const deadline = Date.now() + 5_000;
  while (checks < 3 && Date.now() < deadline) await Bun.sleep(10);
  await lifecycle.remove(safeLeaseName(leaseId));
  expect(events.filter((event) => event === "rm" || event === "exec-exited")).toEqual([
    "exec-exited",
    "rm",
  ]);
});
