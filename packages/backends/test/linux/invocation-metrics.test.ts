import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  argumentLogged,
  cleanup,
  harness,
  limits,
  scratchChecksLogged,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";
import {
  FORGE_METRICS,
  LEAF_CPU_STAT,
  LEAF_MEMORY_PEAK,
  NO_MEMORY_PEAK,
  PLACEMENT_WAIT,
} from "./invocation-fixture.js";

const leaseId = "invocation-metrics";
const args = {
  leaseId,
  execId: "metered",
  argv: ["tool"] as const,
  cwd: ".",
  env: {},
  stdin: null,
  limits: { ...limits, timeoutS: 30 },
  signal: new AbortController().signal,
};

type State = Awaited<ReturnType<typeof harness>>;

async function open(
  state: State,
  kind: "terminal" | "check" = "terminal",
): ReturnType<State["backend"]["createLease"]> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(state.root, PLACEMENT_WAIT), "");
  return await state.backend.createLease({ leaseId, kind, limits, workspaceRoot });
}

/** These tests opt in to the leaf's memory peak; without it the wrapper's figure is reported. */
const optIn = { dependencyOptions: { invocationMemoryPeak: true } };

/** The readings every forged metrics line claims: 9 s of CPU and a 4096 KiB peak. */
const forged = { cpuS: 9, peakRssKiB: 4096 };
/** The readings of the leaf below: 0.25 s of CPU and a 2048 KiB peak. */
const counted = { cpuS: 0.25, peakRssKiB: 2048 };

async function leafCpu(state: State): Promise<void> {
  await writeFile(
    join(state.root, LEAF_CPU_STAT),
    "usage_usec 250000\nuser_usec 200000\nsystem_usec 50000\n",
  );
}

/** A gated workload that forges the wrapper's metrics line in a leaf with the counted readings. */
async function forgingWorkload(state: State): Promise<void> {
  await writeFile(join(state.root, FORGE_METRICS), "");
  await leafCpu(state);
  await writeFile(join(state.root, LEAF_MEMORY_PEAK), "2097152\n");
}

// Kills: reporting a gated direct exec's CPU or memory peak from the workload-written stderr line
// instead of the host's read of its invocation cgroup.
test("a direct exec reports the CPU and memory peak its invocation cgroup counted", async () => {
  const state = await harness(optIn);
  try {
    await open(state);
    await forgingWorkload(state);
    const result = await state.backend.spawnIn(args);
    expect(result.code).toBe(0);
    expect({ cpuS: result.cpuS, peakRssKiB: result.peakRssKiB }).toEqual(counted);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: reporting a gated streamed exec's CPU or memory peak from the workload-written stderr line
// instead of the host's read of its invocation cgroup.
test("a streamed exec reports the CPU and memory peak its invocation cgroup counted", async () => {
  const state = await harness(optIn);
  try {
    await open(state);
    await forgingWorkload(state);
    const child = await state.backend.spawnInStream(args);
    const [, , exit] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
      child.exited,
    ]);
    expect(exit.rc).toBe(0);
    expect({ cpuS: exit.cpuS, peakRssKiB: exit.peakRssKiB }).toEqual(counted);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lease spawn that reports the workload-written CPU or memory peak instead of its leaf's
// counters.
test("a lease spawn reports the CPU and memory peak its invocation cgroup counted", async () => {
  const state = await harness(optIn);
  try {
    const unit = await open(state);
    await forgingWorkload(state);
    const stdin = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.close();
      },
    });
    const child = await unit.spawn({ ...args, stdin });
    const [, , exit] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
      child.exited,
    ]);
    expect(exit).toEqual({ rc: 0, ...counted });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: falling back to the workload-written line when the invocation cgroup cannot be read,
// which lets a workload that hides its counters report any CPU or memory peak it likes.
test("a placed exec whose cgroup counters are unreadable reports neither figure", async () => {
  const state = await harness(optIn);
  try {
    await open(state);
    await writeFile(join(state.root, FORGE_METRICS), "");
    await writeFile(join(state.root, NO_MEMORY_PEAK), "");
    const result = await state.backend.spawnIn(args);
    expect(result.code).toBe(0);
    expect({ cpuS: result.cpuS, peakRssKiB: result.peakRssKiB }).toEqual({
      cpuS: 0,
      peakRssKiB: 0,
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: reporting the wrapper's memory figure where the leaf has no memory.peak, as on a kernel
// before 5.19, or dropping the leaf's CPU reading because its memory reading is missing.
test("a placed exec whose leaf has no memory.peak reports no peak and still its CPU", async () => {
  const state = await harness(optIn);
  try {
    await open(state);
    await writeFile(join(state.root, FORGE_METRICS), "");
    await writeFile(join(state.root, NO_MEMORY_PEAK), "");
    await leafCpu(state);
    const result = await state.backend.spawnIn(args);
    expect(result.code).toBe(0);
    expect({ cpuS: result.cpuS, peakRssKiB: result.peakRssKiB }).toEqual({
      cpuS: counted.cpuS,
      peakRssKiB: 0,
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: zeroing the readings of an invocation that has no cgroup of its own. A check lease runs
// ungated, so the wrapper's line is the only reading there is, and it is reported as before.
test("an ungated exec keeps the wrapper's readings", async () => {
  const state = await harness(optIn);
  try {
    await open(state, "check");
    await writeFile(
      join(state.root, "podman-hook"),
      `if [ "$5" = exec ]; then
        hook_marker=; hook_previous=
        for hook_arg do
          [ "$hook_previous" != cell-exec ] || hook_marker="$hook_arg"; hook_previous="$hook_arg"
        done
        [ -z "$hook_marker" ] || printf '\\n%s:metrics:9000000:4194304\\n' "$hook_marker" >&2
      fi\n`,
    );
    const result = await state.backend.spawnIn(args);
    expect(result.code).toBe(0);
    expect({ cpuS: result.cpuS, peakRssKiB: result.peakRssKiB }).toEqual(forged);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a targeted stop that removes the leaf before reading its counters, so the stopped
// invocation's result can no longer report the CPU and memory it used.
test("a stopped exec reports what its leaf counted before the stop removed it", async () => {
  const state = await harness({ ...optIn, sleepLongGate: true });
  let pending: ReturnType<State["backend"]["spawnIn"]> | undefined;
  try {
    await open(state);
    await forgingWorkload(state);
    pending = state.backend.spawnIn({ ...args, argv: ["sleep-long"] });
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await state.backend.stopInvocation(leaseId, args.execId)).toBe("proven");
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    const result = await pending;
    expect({ cpuS: result.cpuS, peakRssKiB: result.peakRssKiB }).toEqual(counted);
  } finally {
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await pending?.catch(() => undefined);
    await cleanup(state.root);
  }
});

/** The Podman subcommand of each command the fake has run so far, in order. */
async function launches(state: State): Promise<string[]> {
  const lines = (await readFile(state.callLog, "utf8")).split("\n");
  // Each command logs its storage flags first: `--runroot`, its value, then the subcommand.
  return lines.flatMap((line, index) => (line === "--runroot" ? [lines[index + 2] ?? ""] : []));
}

// Kills: reading a placed exec's counters, or delegating its unit's cgroup, with a Podman command
// of its own, which would add a launch to every gated exec.
test("a placed exec's metrics add no Podman launch", async () => {
  const state = await harness(optIn);
  try {
    await open(state);
    await forgingWorkload(state);
    await writeFile(join(state.root, "empty-on-exit"), "");
    // The lease's scratch check runs in the background after its start, so it is counted out first.
    await scratchChecksLogged(state.callLog, 1);
    const before = await launches(state);
    const first = await state.backend.spawnIn(args);
    const afterFirst = await launches(state);
    const second = await state.backend.spawnIn({ ...args, execId: "metered-again" });
    const afterSecond = await launches(state);
    expect([first.peakRssKiB, second.peakRssKiB]).toEqual([counted.peakRssKiB, counted.peakRssKiB]);
    // The exec, the unit's identity, the placement write and the leaf's removal; a later exec
    // needs no identity.
    expect(afterFirst.slice(before.length).sort()).toEqual([
      "exec",
      "inspect",
      "unshare",
      "unshare",
    ]);
    expect(afterSecond.slice(afterFirst.length).sort()).toEqual(["exec", "unshare", "unshare"]);
  } finally {
    await cleanup(state.root);
  }
});
