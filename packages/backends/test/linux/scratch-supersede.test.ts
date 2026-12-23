import { expect, spyOn, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  ContainerLifecycle,
  LeaseTeardown,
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
  expect(released.elapsedMs).toBeLessThan(1_000);
}, 20_000);

// Kills: superseding a scratch check with SIGTERM alone, which a podman exec that ignores it
// outlives, or a bound shorter than the grace before SIGKILL.
test("a scratch check that ignores SIGTERM is killed before podman rm", async () => {
  const released = await releaseDuringCheck(true);
  expect(released.log).not.toContain("scratch-check-running");
  expect(released.running).toEqual([]);
  expect(released.elapsedMs).toBeGreaterThanOrEqual(900);
  expect(released.elapsedMs).toBeLessThan(2_000);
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

// Kills: a release that hangs on a scratch check exec whose exit is never observed, or one that
// skips the bound and removes the unit at once without saying so.
test("a scratch check exec that never exits holds podman rm for the 2 s bound only", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const calls: string[] = [];
    let stuck = false;
    const lifecycle = new ContainerLifecycle({
      base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
      run: (request): Promise<CommandResult> => {
        calls.push(request.argv[0] ?? "");
        if (request.argv.at(-1) !== SCRATCH_CHECK_NAME) return Promise.resolve(result());
        if (!stuck) return Promise.resolve(result({ stdout: encoder.encode(proven) }));
        // An exec client that outlives every signal: its exit is never observed.
        request.trackExit?.(new Promise<number>(() => undefined), 1);
        return new Promise<CommandResult>(() => undefined);
      },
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
    await lifecycle.create({ leaseId, kind: "check", limits, image }, "/state/workspaces/x");
    await lifecycle.start(leaseId);
    await lifecycle.assertScratchProven(leaseId);
    stuck = true;
    await lifecycle.reap(leaseId);
    const started = performance.now();
    await lifecycle.release(leaseId);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeGreaterThanOrEqual(1_900);
    expect(elapsedMs).toBeLessThan(3_000);
    expect(calls.lastIndexOf("rm")).toBeGreaterThan(calls.lastIndexOf("exec"));
    expect(lifecycle.hasDependencyLease(leaseId)).toBe(false);
    expect(errors).toHaveBeenCalledWith(
      "a superseded scratch check exec did not exit within 2000 ms; removing its unit anyway",
    );
  } finally {
    errors.mockRestore();
  }
});
