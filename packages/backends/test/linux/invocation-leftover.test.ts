import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, limits, scratchChecksLogged } from "./harness.js";
import { DELEGATED_LEFTOVER, PLACEMENT_WAIT } from "./invocation-fixture.js";

const leaseId = "invocation-leftover";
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

/** Opens a terminal lease and runs one gated exec in it, so its unit has been resolved. */
async function open(state: State): Promise<void> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(state.root, PLACEMENT_WAIT), "");
  await writeFile(join(state.root, "empty-on-exit"), "");
  await state.backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
  expect((await state.backend.spawnIn(args)).code).toBe(0);
}

/** How many times the fake has run the Podman subcommand `verb` so far. */
async function launched(state: State, verb: string): Promise<number> {
  const lines = (await readFile(state.callLog, "utf8")).split("\n");
  // Each command logs its storage flags first: `--runroot`, its value, then the subcommand.
  return lines.filter((line, index) => line === "--runroot" && lines[index + 2] === verb).length;
}

async function counts(state: State): Promise<Record<string, number>> {
  const verbs = ["start", "inspect", "unshare"];
  const each = await Promise.all(verbs.map((verb) => launched(state, verb)));
  return Object.fromEntries(verbs.map((verb, index) => [verb, each[index] ?? 0]));
}

function added(before: Record<string, number>, after: Record<string, number>): typeof before {
  return Object.fromEntries(
    Object.entries(after).map(([verb, count]) => [verb, count - (before[verb] ?? 0)]),
  );
}

/** Stops and restarts the unit, up to the background scratch check that follows its second start. */
async function reapOnce(state: State): Promise<void> {
  await state.backend.reap(leaseId);
  await scratchChecksLogged(state.callLog, 2);
}

/** A stop leaves the unit's cgroup delegated after every record of its placements is gone. */
async function leaveDelegated(state: State): Promise<void> {
  await reapOnce(state);
  await writeFile(join(state.root, DELEGATED_LEFTOVER), "");
}

// Kills: an opt-in under which a delegated cgroup that outlived a stop, and that no placement
// record names any longer, makes every later start of the unit fail: the clearing after a stop
// goes by those records alone. The refused start must find the cgroup by the unit's identity,
// clear it and start once more.
test.each([
  ["a whole-unit stop", (state: State): Promise<void> => state.backend.reap(leaseId)],
  ["a start", (state: State): Promise<void> => state.backend.startUnit(leaseId)],
] as const)(
  "with invocationMemoryPeak %s clears a delegated cgroup left with no record of it",
  async (_label, restart) => {
    const state = await harness({ dependencyOptions: { invocationMemoryPeak: true } });
    try {
      await open(state);
      await leaveDelegated(state);
      const before = await counts(state);
      await restart(state);
      expect(await Bun.file(join(state.root, DELEGATED_LEFTOVER)).exists()).toBe(false);
      // The refused start, the unit's identity, the clearing and the start that then succeeds.
      expect(added(before, await counts(state))).toEqual({ start: 2, inspect: 1, unshare: 1 });
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: retrying a start that failed for another reason, where no delegated cgroup was left to
// clear: the failure must be reported after the one look, with no clearing and no second start.
test("with invocationMemoryPeak a start that fails with nothing left to clear is reported", async () => {
  const state = await harness({ dependencyOptions: { invocationMemoryPeak: true } });
  try {
    await open(state);
    await reapOnce(state);
    await writeFile(join(state.root, "dependency-start-fail"), "");
    const before = await counts(state);
    let failure: unknown;
    await state.backend.reap(leaseId).catch((error: unknown) => {
      failure = error;
    });
    expect(failure).toBeInstanceOf(Error);
    expect(added(before, await counts(state))).toEqual({ start: 1, inspect: 1, unshare: 0 });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: looking for a delegated cgroup after a failed start in a backend that did not opt in,
// which never delegates one: its failed start must fail as it did before the option existed, with
// no further launch.
test("by default a refused start is reported without looking for a delegated cgroup", async () => {
  const state = await harness();
  try {
    await open(state);
    await leaveDelegated(state);
    const before = await counts(state);
    let failure: unknown;
    await state.backend.reap(leaseId).catch((error: unknown) => {
      failure = error;
    });
    expect(failure).toBeInstanceOf(Error);
    expect(added(before, await counts(state))).toEqual({ start: 1, inspect: 0, unshare: 0 });
  } finally {
    await cleanup(state.root);
  }
});
