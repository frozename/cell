import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import { PROBE_UNIT, PROBE_WORKSPACE } from "./fake-inspection.js";
import { cleanup, harness, image, limits } from "./harness.js";
import {
  LEAF_MEMORY_PEAK,
  NO_MEMORY_PEAK,
  PLACEMENT_WAIT,
  REFUSE_DELEGATION,
} from "./invocation-fixture.js";

const PROBE_EXEC = "cell-probe-boundary";
const DELEGATED_EXEC = "cell-probe-delegated";
const FAILED: CommandResult = {
  code: 1,
  stdout: new Uint8Array(),
  stderr: new Uint8Array(),
  timedOut: false,
  outputLimitReached: false,
  streamsClosedByBound: false,
  cpuS: 0,
  peakRssKiB: 0,
};

// Kills: Podman 4.9 mount option ordering or extra options reject a valid unit, or probe skips production isolation checks.
test("probe accepts Podman 4.9 mount tuples and validates the auto-userns unit", async () => {
  const state = await harness();
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
      storageLimit: "unenforced",
    });
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("--image-volume=ignore");
    expect(argv).toContain("--entrypoint");
    expect(argv).toContain("--init");
    expect(argv).toContain("/proc/self/uid_map");
    expect(argv).toContain("/proc/self/gid_map");
    expect(argv).toContain("/proc/self/status");
    expect(argv).toContain("/proc/1/comm");
    expect(argv).toContain(PROBE_UNIT);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the probe's podman info bound is too short for a cold rootless start (several seconds).
test("tolerates a slow first podman info within the default probe bound", async () => {
  const state = await harness({ delayedInfo: true });
  try {
    expect((await state.backend.probe()).detail).not.toBe("Podman info timed out");
  } finally {
    await cleanup(state.root);
  }
}, 20_000);

// Kills: the probe trusting the inspection's tmpfs options when the runner applied no size limit,
// or clamped the size beyond one page of slack below the requested split.
test("reports a clear unavailable reason when the in-unit tmpfs size drifted", async () => {
  for (const tmpfsReportedSize of [4 * 1024 ** 3, 589_824 - 65_537]) {
    const state = await harness({ tmpfsReportedSize });
    try {
      const probe = await state.backend.probe();
      expect(probe.available).toBe(false);
      expect(probe.detail).toContain("probe tmpfs size for /tmp");
    } finally {
      await cleanup(state.root);
    }
  }
}, 30_000);

// Kills: rejecting the page-aligned split the kernel reports back for a correctly applied size,
// or accepting a size rounded further up than one page of slack.
test("accepts the page-rounded tmpfs size within one page of the split", async () => {
  for (const tmpfsReportedSize of [589_824, 589_824 + 65_536]) {
    const state = await harness({ tmpfsReportedSize });
    try {
      expect((await state.backend.probe()).available).toBe(true);
    } finally {
      await cleanup(state.root);
    }
  }
  const over = await harness({ tmpfsReportedSize: 589_824 + 65_537 });
  try {
    const probe = await over.backend.probe();
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("probe tmpfs size for /tmp");
  } finally {
    await cleanup(over.root);
  }
}, 30_000);

// Kills: the probe trusting the inspection's nr_inodes option when the runner applied no inode
// cap (an uncapped tmpfs reports a RAM-derived total) or a different one, or skipping df -i.
test("reports a clear unavailable reason when the in-unit tmpfs inode cap drifted", async () => {
  for (const tmpfsReportedInodes of [1_000_000, 2047, 2049]) {
    const state = await harness({ tmpfsReportedInodes });
    try {
      const probe = await state.backend.probe();
      expect(probe.available).toBe(false);
      expect(probe.detail).toContain("probe tmpfs inodes for /tmp");
      expect(probe.detail).toContain("expected the split 2048");
    } finally {
      await cleanup(state.root);
    }
  }
  const state = await harness();
  try {
    expect((await state.backend.probe()).available).toBe(true);
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("-i");
    expect(argv).toContain(
      "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,size=589824,nr_inodes=2048",
    );
  } finally {
    await cleanup(state.root);
  }
}, 30_000);

// Kills: the probe trusting the inspection when the unit sees a tmpfs without noexec, or a tmpfs
// root the sandbox user does not own with the expected mode.
test("reports a clear unavailable reason when the in-unit tmpfs mount drifted", async () => {
  const cases = [
    [{ tmpfsMountOptions: "rw,nosuid,nodev,relatime" }, "probe tmpfs mount for /tmp"],
    [{ tmpfsRootStat: "/tmp 1777 0 0" }, "probe tmpfs owner for /tmp"],
    [{ tmpfsRootStat: "/tmp 755 1000 1000" }, "probe tmpfs owner for /tmp"],
  ] as const;
  for (const [settings, detail] of cases) {
    const state = await harness(settings);
    try {
      const probe = await state.backend.probe();
      expect(probe.available).toBe(false);
      expect(probe.detail).toContain(detail);
    } finally {
      await cleanup(state.root);
    }
  }
}, 30_000);

// Kills: a Podman management operation can hang indefinitely without a named timeout result.
test("reports a clear timeout when Podman info exceeds its management deadline", async () => {
  const state = await harness({ delayedInfo: true, probeInfoTimeoutMs: 1_000 });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "Podman info timed out",
    });
  } finally {
    await cleanup(state.root);
  }
}, 10_000);

// Kills: the probe reports a Podman runner available when the --init executable is missing, or
// still runs the gated probe in a unit that failed its inspection.
test("reports a clear unavailable reason when Podman init cannot run", async () => {
  const state = await harness({ initMissing: true });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("Podman --init is unavailable");
    expect(await readFile(state.argvLog, "utf8")).not.toContain(PROBE_EXEC);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: assuming invocation support from Podman info, or applying the gate despite a failed probe.
test("reports unavailable invocation isolation and starts gated kinds without the gate", async () => {
  const state = await harness({ cleanupToolMissing: true });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(true);
    expect(probe.detail).toContain("invocation isolation unavailable");
    const leaseId = "probe-fallback";
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.startUnit(leaseId);
    const result = await state.backend.execUnit({
      leaseId,
      execId: "plain",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(result.code).toBe(0);
    expect(await state.backend.stopInvocation(leaseId, "plain")).toBe("proven");
    const log = await readFile(state.argvLog, "utf8");
    expect(log).toContain("\ncell-exec\n");
    expect(log).toMatch(/\ncell-exec\ncell-metrics-[^\n]+\n\ntool\n/);
    expect(log).toContain("\nstop\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: running the gated probe even though the host does not provide its ptrace policy.
test("reports the host ptrace requirement before running the gated probe", async () => {
  const state = await harness();
  try {
    await Bun.write(`${state.root}/ptrace-scope`, "0\n");
    const probe = await state.backend.probe();
    expect(probe.available).toBe(true);
    expect(probe.detail).toContain("ptrace_scope");
    expect(await readFile(state.argvLog, "utf8")).not.toContain("cell-probe-boundary");
  } finally {
    await cleanup(state.root);
  }
});

function isPlacementWrite(argv: readonly string[]): boolean {
  const at = argv.indexOf("cell-cgroup");
  return at !== -1 && argv.length - at - 1 === 6;
}

/** A runner that patches the result of the gated probe's own exec, or of the exec `mark` names. */
function probeRun(
  exec: Partial<CommandResult>,
  mark = PROBE_EXEC,
): (request: CommandRequest) => Promise<CommandResult> {
  return async (request) => {
    const result = await runPodmanProcess(request);
    return request.argv.includes(mark) ? { ...result, ...exec } : result;
  };
}

// Kills: passing the gated probe when its command failed, timed out or did not print its ready line.
test.each([
  ["a failed command", { code: 1 }],
  ["a timed-out command", { timedOut: true }],
  ["a missing ready line", { stdout: new TextEncoder().encode("invocation-read") }],
] as const)("the gated probe fails on %s", async (_label, exec) => {
  const state = await harness({ internals: { run: probeRun(exec) } });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(true);
    expect(probe.detail).toContain("gated probe command did not complete");
  } finally {
    await cleanup(state.root);
  }
});

type State = Awaited<ReturnType<typeof harness>>;

/** The probe checks an exec in a delegated unit only for a backend that opted in to delegating. */
const optIn = { dependencyOptions: { invocationMemoryPeak: true } };

/** Runs one command in a new terminal lease and returns its exit code. */
async function leaseExec(state: State): Promise<number> {
  const leaseId = "after-probe";
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(state.root, PLACEMENT_WAIT), "");
  await state.backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
  const result = await state.backend.spawnIn({
    leaseId,
    execId: "gated",
    argv: ["tool"],
    cwd: ".",
    env: {},
    stdin: null,
    limits: { ...limits, timeoutS: 30 },
    signal: new AbortController().signal,
  });
  return result.code;
}

/**
 * A runner that records whether each placement write was told to delegate its unit, patches the
 * result of the probe's exec in the delegated unit while `failing` holds one, and fails the
 * placement write `failing.write` counts to without running it.
 */
function delegationRun(failing: { exec?: Partial<CommandResult>; write?: number }): {
  readonly delegations: (string | undefined)[];
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
} {
  const delegations: (string | undefined)[] = [];
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    if (isPlacementWrite(request.argv)) {
      delegations.push(request.argv.at(-1));
      if (delegations.length === failing.write) return FAILED;
    }
    const result = await runPodmanProcess(request);
    return request.argv.includes(DELEGATED_EXEC) ? { ...result, ...failing.exec } : result;
  };
  return { delegations, run };
}

const UNAVAILABLE = "rootless Podman with cgroup v2; invocation memory peak unavailable: ";

// Kills: a probe that delegates its unit, or runs the exec that checks a delegated unit, for a
// backend that did not opt in to the leaf's memory peak.
test("by default the probe neither delegates its unit nor runs an exec after its gated one", async () => {
  const { delegations, run } = delegationRun({});
  const state = await harness({ gateFromProbe: true, internals: { run } });
  try {
    expect((await state.backend.probe()).detail).toBe("rootless Podman with cgroup v2");
    expect(delegations).toEqual([""]);
    expect(await readFile(state.argvLog, "utf8")).not.toContain(DELEGATED_EXEC);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: giving up the whole invocation boundary, or still delegating lease units, on a host whose
// runtime cannot complete an exec in a unit whose cgroup a placement delegated. Only the memory
// reading has to go there: a lease's commands stay gated, with their proven stop and own CPU figure.
test.each([
  ["fails", { code: 126 }],
  ["times out", { timedOut: true }],
] as const)(
  "a host whose exec after the delegation %s keeps the gate and leaves units undelegated",
  async (_label, exec) => {
    const { delegations, run } = delegationRun({ exec });
    const state = await harness({ ...optIn, gateFromProbe: true, internals: { run } });
    try {
      const probe = await state.backend.probe();
      expect(probe.available).toBe(true);
      expect(probe.detail).toBe(`${UNAVAILABLE}exec after cgroup delegation did not complete`);
      expect(await leaseExec(state)).toBe(0);
      // The probe's first write delegates and its second keeps the delegated unit as it is; the
      // lease's write is gated but is told nothing about memory.
      expect(delegations).toEqual(["delegate", "keep", ""]);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: a check that only sees the exec after the delegation start and exit. The placement write
// refuses a root outside the unit cgroup and its home, so on a runtime that starts such an exec
// anywhere else every command after a lease's first would fail to place.
test("a host whose exec after the delegation cannot be placed leaves units undelegated", async () => {
  const { delegations, run } = delegationRun({ write: 2 });
  const state = await harness({ ...optIn, gateFromProbe: true, internals: { run } });
  try {
    const probe = await state.backend.probe();
    expect(probe.detail).toBe(`${UNAVAILABLE}exec after cgroup delegation was not placed`);
    expect(await leaseExec(state)).toBe(0);
    expect(delegations).toEqual(["delegate", "keep", ""]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: passing the check when the probe's own unit was never delegated, where the exec after
// its gated one proves nothing about a delegated unit; running that exec there anyway; or
// delegating lease units on a kernel whose cgroups have no memory.peak, which would restructure
// every unit for a reading no leaf can give.
test.each([
  [NO_MEMORY_PEAK, "unit cgroup has no memory.peak"],
  [REFUSE_DELEGATION, "unit cgroup could not be delegated"],
] as const)("a host with %s leaves units undelegated without a further exec", async (flag, why) => {
  const { delegations, run } = delegationRun({});
  const state = await harness({ ...optIn, gateFromProbe: true, internals: { run } });
  try {
    await writeFile(join(state.root, flag), "");
    const probe = await state.backend.probe();
    expect(probe.available).toBe(true);
    expect(probe.detail).toBe(`${UNAVAILABLE}${why}`);
    expect(await readFile(state.argvLog, "utf8")).not.toContain(DELEGATED_EXEC);
    expect(await leaseExec(state)).toBe(0);
    expect(delegations).toEqual(["delegate", ""]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: delegating lease units on a host where the leaf of an exec placed in a delegated unit
// still gives the host no memory peak to read.
test("a host whose invocation cgroup reports no memory peak leaves units undelegated", async () => {
  const { delegations, run } = delegationRun({});
  const state = await harness({ ...optIn, gateFromProbe: true, internals: { run } });
  try {
    await writeFile(join(state.root, LEAF_MEMORY_PEAK), "unknown\n");
    const probe = await state.backend.probe();
    expect(probe.detail).toBe(`${UNAVAILABLE}invocation cgroup reported no memory peak`);
    expect(await leaseExec(state)).toBe(0);
    expect(delegations).toEqual(["delegate", "keep", ""]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: leaving units undelegated after a later probe whose exec in the delegated unit completes,
// so one transient failure costs every later invocation its memory reading until the node restarts;
// or a probe that no longer tries the delegation once units are left undelegated.
test("a later probe whose exec after the delegation completes delegates units again", async () => {
  const failing: { exec?: Partial<CommandResult> } = { exec: { code: 126 } };
  const { delegations, run } = delegationRun(failing);
  const state = await harness({ ...optIn, gateFromProbe: true, internals: { run } });
  try {
    expect((await state.backend.probe()).detail).toContain("invocation memory peak unavailable");
    delete failing.exec;
    // The fake's `podman unshare` removes nothing, and the harness names every probe alike.
    await rm(join(state.root, "workspaces", PROBE_WORKSPACE), { recursive: true });
    expect((await state.backend.probe()).detail).toBe("rootless Podman with cgroup v2");
    expect(await leaseExec(state)).toBe(0);
    // Each probe delegates its own unit and places a second exec there; then the lease's.
    expect(delegations).toEqual(["delegate", "keep", "delegate", "keep", "delegate"]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: passing the gated probe on a successful command whose client was never placed.
test("the gated probe fails when the runner never reports its client", async () => {
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    if (!request.argv.includes(PROBE_EXEC)) return await runPodmanProcess(request);
    return {
      code: 0,
      stdout: new TextEncoder().encode("invocation-ready"),
      stderr: new Uint8Array(),
      timedOut: false,
      outputLimitReached: false,
      streamsClosedByBound: false,
      cpuS: 0,
      peakRssKiB: 0,
    };
  };
  const state = await harness({ internals: { run } });
  try {
    expect((await state.backend.probe()).detail).toContain("gated probe command did not complete");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: reading the probe placement before its write settled.
test("the gated probe fails when its placement write does not settle", async () => {
  const write = Promise.withResolvers<undefined>();
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    if (isPlacementWrite(request.argv)) await write.promise;
    return await runPodmanProcess(request);
  };
  const state = await harness({ internals: { run } });
  try {
    const probe = await state.backend.probe();
    expect(probe.detail).toContain("gated probe placement did not settle");
  } finally {
    write.resolve(undefined);
    await cleanup(state.root);
  }
}, 15_000);

// Kills: running the probe workload as root.
test("the gated probe runs its workload unprivileged", async () => {
  const state = await harness();
  try {
    expect((await state.backend.probe()).detail).not.toContain("invocation isolation unavailable");
    const log = await readFile(state.argvLog, "utf8");
    const execs = log.split("\nexec\n").filter((part) => part.includes(PROBE_EXEC));
    expect(execs.map((part) => part.split("\n")[0])).toEqual(["--user=1000:1000"]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: reporting the gated probe's failure unbounded, which lets Podman's stderr fill the detail.
test("the gated probe's failure is bounded in the probe detail", async () => {
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    const result = await runPodmanProcess(request);
    if (!request.argv.includes("{{.Id}} {{.State.Pid}}")) return result;
    return { ...result, code: 125, stderr: new TextEncoder().encode("x".repeat(4000)) };
  };
  const state = await harness({ internals: { run } });
  try {
    const { detail } = await state.backend.probe();
    expect(detail).toContain("invocation isolation unavailable: invocation placement unavailable");
    expect(detail.length).toBeLessThan(2_200);
  } finally {
    await cleanup(state.root);
  }
});
