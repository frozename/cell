import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import { fakeCalls, verb } from "./fake-calls.js";
import { cleanup, harness, limits, scratchChecksLogged } from "./harness.js";
import {
  FORGE_METRICS,
  LEAF_CPU_STAT,
  LEAF_MEMORY_PEAK,
  PLACEMENT_WAIT,
} from "./invocation-fixture.js";

const leaseId = "invocation-memory-default";
const args = {
  leaseId,
  execId: "first",
  argv: ["tool"] as const,
  cwd: ".",
  env: {},
  stdin: null,
  limits: { ...limits, timeoutS: 30 },
  signal: new AbortController().signal,
};

type State = Awaited<ReturnType<typeof harness>>;

/** Opens a terminal lease whose gated execs forge a 4096 KiB peak in a leaf that counted 2048. */
async function open(state: State): Promise<void> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(state.root, PLACEMENT_WAIT), "");
  await writeFile(join(state.root, "empty-on-exit"), "");
  await state.backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
  await writeFile(join(state.root, FORGE_METRICS), "");
  await writeFile(join(state.root, LEAF_CPU_STAT), "usage_usec 250000\n");
  await writeFile(join(state.root, LEAF_MEMORY_PEAK), "2097152\n");
}

// Kills: reading a placed exec's memory peak from its leaf without the opt-in, or zeroing the
// wrapper's figure there; the CPU reading comes from the leaf either way.
test("by default a placed exec keeps the wrapper's memory figure beside its leaf's CPU", async () => {
  const state = await harness();
  try {
    await open(state);
    const result = await state.backend.spawnIn(args);
    expect(result.code).toBe(0);
    expect({ cpuS: result.cpuS, peakRssKiB: result.peakRssKiB }).toEqual({
      cpuS: 0.25,
      peakRssKiB: 4096,
    });
  } finally {
    await cleanup(state.root);
  }
});

/** A runner that records the last argument of each placement write: what it may do to the unit. */
function placementRun(): {
  readonly delegations: (string | undefined)[];
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
} {
  const delegations: (string | undefined)[] = [];
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    const at = request.argv.indexOf("cell-cgroup");
    if (at !== -1 && request.argv.length - at - 1 === 6) delegations.push(request.argv.at(-1));
    return await runPodmanProcess(request);
  };
  return { delegations, run };
}

// Kills: delegating a unit's cgroup without the opt-in, in the probe's unit or in a lease's; or an
// opt-in that never delegates. With the option the first write in the probe's unit and in the
// lease's unit delegates it, and each later write keeps the unit delegated within its budget.
test.each([
  ["by default no placement write", {}, ["", "", ""]],
  [
    "with invocationMemoryPeak a unit's first placement write",
    { invocationMemoryPeak: true },
    ["delegate", "keep", "delegate", "keep"],
  ],
] as const)("%s delegates its unit", async (_label, dependencyOptions, expected) => {
  const { delegations, run } = placementRun();
  const state = await harness({ gateFromProbe: true, internals: { run }, dependencyOptions });
  try {
    expect((await state.backend.probe()).detail).toBe("rootless Podman with cgroup v2");
    await open(state);
    await state.backend.spawnIn(args);
    await state.backend.spawnIn({ ...args, execId: "second" });
    expect(delegations).toEqual([...expected]);
  } finally {
    await cleanup(state.root);
  }
});

/** How many times the fake has run each Podman subcommand so far. */
async function launches(state: State): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const name of (await fakeCalls(state.callLog)).map(verb))
    counts[name] = (counts[name] ?? 0) + 1;
  return counts;
}

function added(before: Record<string, number>, after: Record<string, number>): typeof before {
  const delta: Record<string, number> = {};
  for (const [verb, count] of Object.entries(after)) {
    const more = count - (before[verb] ?? 0);
    if (more > 0) delta[verb] = more;
  }
  return delta;
}

/** The Podman launches of each verb of one lease's life, in the fake harness. */
async function verbLaunches(state: State): Promise<Record<string, Record<string, number>>> {
  // The scratch check after a start runs in the background; its exec belongs to that verb, so the
  // verb ends once the fake has recorded it.
  const steps: Record<string, () => Promise<unknown>> = {
    probe: () => state.backend.probe(),
    acquire: async () => {
      await open(state);
      await scratchChecksLogged(state.callLog, 1);
    },
    firstExec: () => state.backend.spawnIn(args),
    warmExec: () => state.backend.spawnIn({ ...args, execId: "second" }),
    reap: async () => {
      await state.backend.reap(leaseId);
      await scratchChecksLogged(state.callLog, 2);
    },
    release: () => state.backend.releaseUnit(leaseId),
  };
  const counted: Record<string, Record<string, number>> = {};
  // A finished command leaves its leaf empty, as on a real host, so each leaf's removal runs.
  await writeFile(join(state.root, "empty-on-exit"), "");
  for (const [verb, step] of Object.entries(steps)) {
    const before = await launches(state);
    await step();
    counted[verb] = added(before, await launches(state));
  }
  return counted;
}

/**
 * What each verb launches without the option, pinned. The probe's one `ps` lists the probe units
 * that earlier processes left.
 */
const DEFAULT_LAUNCHES = {
  probe: {
    create: 1,
    exec: 10,
    info: 1,
    inspect: 2,
    ps: 1,
    rm: 1,
    start: 1,
    unshare: 4,
    volume: 4,
  },
  acquire: { create: 1, exec: 1, start: 1, volume: 2 },
  firstExec: { exec: 1, inspect: 1, unshare: 2 },
  warmExec: { exec: 1, unshare: 2 },
  reap: { exec: 1, start: 1, stop: 1 },
  release: { rm: 1, volume: 1 },
};

// Kills: any Podman launch the opt-in's code adds to a backend that did not opt in: the probe's
// exec in a delegated unit, or the clearing of a stopped unit whose leaves are already gone.
test("by default every verb launches what it launched before the option existed", async () => {
  const state = await harness({ gateFromProbe: true });
  try {
    expect(await verbLaunches(state)).toEqual(DEFAULT_LAUNCHES);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an opt-in that adds a Podman launch to a gated exec, or one whose probe and whole-unit
// stop launch more than the commands named here. The fake's stopped unit always still has its
// cgroup, so the reap of a unit that ran a gated exec runs the one clearing command a real host
// seldom needs; the release that follows it has no placement left to clear. The engine options
// reach Podman as arguments of a create, so with them the counts are the same.
test.each([
  ["alone", {}],
  ["with the engine options", { seccompProfiles: true, ociRuntime: "crun" }],
] as const)("invocationMemoryPeak %s launches more in two verbs only", async (_label, engine) => {
  const state = await harness({
    gateFromProbe: true,
    dependencyOptions: { ...engine, invocationMemoryPeak: true },
  });
  try {
    expect(await verbLaunches(state)).toEqual({
      ...DEFAULT_LAUNCHES,
      // The exec in the delegated unit, its placement write and the removal of its leaf.
      probe: { ...DEFAULT_LAUNCHES.probe, exec: 11, unshare: 6 },
      reap: { ...DEFAULT_LAUNCHES.reap, unshare: 1 },
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an engine option lost from a unit whose cgroup is delegated, a memory peak lost from a
// unit created with the engine options, or a probe that does not open the runsc gate once its
// second exec has run.
test.each(["crun", "runsc"] as const)(
  "a unit with a seccomp profile and %s still reports its invocation's own peak",
  async (ociRuntime) => {
    const { delegations, run } = placementRun();
    const state = await harness({
      gateFromProbe: true,
      internals: { run },
      dependencyOptions: { seccompProfiles: true, ociRuntime, invocationMemoryPeak: true },
    });
    try {
      expect(await state.backend.probe()).toMatchObject({
        available: true,
        detail: "rootless Podman with cgroup v2",
      });
      await open(state);
      expect((await state.backend.spawnIn(args)).peakRssKiB).toBe(2048);
      expect(delegations).toEqual(["delegate", "keep", "delegate"]);
      const creates = (await fakeCalls(state.callLog)).filter((argv) => verb(argv) === "create");
      expect(creates.map((argv) => argv.slice(0, 3))).toEqual([
        ["--runtime", ociRuntime, "create"],
        ["--runtime", ociRuntime, "create"],
      ]);
      const profiles = creates.map((argv) =>
        argv
          .filter((arg) => arg.startsWith("--security-opt=seccomp="))
          .map((arg) => basename(arg).replace(/-[^-]+\.json$/, "")),
      );
      expect(profiles).toEqual([["check-build"], ["terminal"]]);
    } finally {
      await cleanup(state.root);
    }
  },
);
