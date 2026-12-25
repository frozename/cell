import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  argumentLogged,
  cleanup,
  harness,
  limits,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";
import { FORGE_METRICS, LEAF_CPU_STAT, PLACEMENT_WAIT } from "./invocation-fixture.js";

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

async function open(state: State): ReturnType<State["backend"]["createLease"]> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(state.root, PLACEMENT_WAIT), "");
  return await state.backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
}

/** A gated workload that forges the wrapper's metrics line in a leaf that used 0.25 s of CPU. */
async function forgingWorkload(state: State): Promise<void> {
  await writeFile(join(state.root, FORGE_METRICS), "");
  await writeFile(
    join(state.root, LEAF_CPU_STAT),
    "usage_usec 250000\nuser_usec 200000\nsystem_usec 50000\n",
  );
}

// Kills: reporting a gated direct exec's CPU from the workload-written stderr line instead of the
// host's read of its invocation cgroup.
test("a direct exec reports the CPU its invocation cgroup counted", async () => {
  const state = await harness();
  try {
    await open(state);
    await forgingWorkload(state);
    const result = await state.backend.spawnIn(args);
    expect(result.code).toBe(0);
    expect(result.cpuS).toBe(0.25);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: reporting a gated streamed exec's CPU from the workload-written stderr line instead of
// the host's read of its invocation cgroup.
test("a streamed exec reports the CPU its invocation cgroup counted", async () => {
  const state = await harness();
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
    expect(exit.cpuS).toBe(0.25);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lease spawn that reports the workload-written CPU line instead of its leaf's counter.
test("a lease spawn reports the CPU its invocation cgroup counted", async () => {
  const state = await harness();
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
    expect(exit).toEqual({ rc: 0, cpuS: 0.25, peakRssKiB: 4096 });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: falling back to the workload-written CPU line when the invocation cgroup cannot be read,
// which lets a workload that hides its counter report any CPU it likes.
test("a placed exec whose cgroup counter is unreadable reports no CPU", async () => {
  const state = await harness();
  try {
    await open(state);
    await writeFile(join(state.root, FORGE_METRICS), "");
    const result = await state.backend.spawnIn(args);
    expect(result.code).toBe(0);
    expect(result.cpuS).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a targeted stop that removes the leaf before reading its counter, so the stopped
// invocation's result can no longer report the CPU it used.
test("a stopped exec reports the CPU its leaf counted before the stop removed it", async () => {
  const state = await harness({ sleepLongGate: true });
  let pending: ReturnType<State["backend"]["spawnIn"]> | undefined;
  try {
    await open(state);
    await forgingWorkload(state);
    pending = state.backend.spawnIn({ ...args, argv: ["sleep-long"] });
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await state.backend.stopInvocation(leaseId, args.execId)).toBe("proven");
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    expect((await pending).cpuS).toBe(0.25);
  } finally {
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await pending?.catch(() => undefined);
    await cleanup(state.root);
  }
});
