import { expect, test } from "bun:test";

import { InvocationBoundary } from "#linux-invocation-boundary";

import {
  type CommandRequest,
  type CommandResult,
  commandResult,
  conmon,
  containerId,
  fixture,
  group,
  proc,
  unitCgroup,
} from "./invocation-cgroup-fixture.js";

type Placement = Parameters<InvocationBoundary["stop"]>[0];
type Entry = Parameters<InvocationBoundary["fence"]>[0] extends Iterable<infer T> ? T : never;

const initPid = 40;

function isPlacementWrite(argv: readonly string[]): boolean {
  const at = argv.indexOf("cell-cgroup");
  return at !== -1 && argv.length - at - 1 === 6;
}

interface Setup {
  readonly boundary: InvocationBoundary;
  readonly host: ReturnType<typeof fixture>;
  /** Each placement write's last argument, in the order the writes started. */
  readonly delegations: (string | undefined)[];
  /** While set, every placement write waits for it before it completes. */
  hold?: Promise<void>;
  /** Starts the placement of the exec root `pid`, a child of its own exec monitor. */
  readonly place: (pid: number) => { readonly placement: Placement; readonly done: Promise<void> };
}

/** A boundary over the real cgroup operations and an in-memory host with one running unit. */
function setup(memoryPeak: boolean): Setup {
  const host = fixture({ memoryPeak });
  proc(host.files, initPid, 1);
  const state: Setup = {
    host,
    delegations: [],
    boundary: new InvocationBoundary(
      {
        base: (argv) => ({ argv, env: {} }),
        run: (): Promise<CommandResult> =>
          Promise.resolve({
            ...commandResult(),
            stdout: new TextEncoder().encode(`${containerId} ${String(initPid)}\n`),
          }),
      },
      host.boundary,
    ),
    place: (pid) => {
      const leafName = `invoke-${String(pid)}`;
      conmon(host.files, pid + 1000, pid, `session-${String(pid)}`);
      host.files.set(`/proc/${String(pid)}/cmdline`, `/bin/sh\0${leafName}\0`);
      const placement: Placement = {
        leafName,
        cancellation: new AbortController(),
        verified: false,
      };
      const done = state.boundary.place({
        container: "unit",
        placement,
        clientPid: 99,
        clientExit: new Promise<number>(() => undefined),
        signal: new AbortController().signal,
        assertCurrent: () => undefined,
      });
      return { placement, done };
    },
  };
  host.onCommand.run = async (request: CommandRequest): Promise<CommandResult> => {
    if (!isPlacementWrite(request.argv)) return commandResult();
    state.delegations.push(request.argv.at(-1));
    const pid = Number(request.argv.at(-5));
    await state.hold;
    proc(host.files, pid, pid + 1000, `${group}/invoke-${String(pid)}`);
    return commandResult();
  };
  return state;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Bun.sleep(0);
}

// Kills: delegating a unit, or making its placement writes take turns, in a backend that did not
// opt in to the leaf's memory peak: before the option existed every write ran at once.
test("without the memory peak option placement writes run together and never delegate", async () => {
  const state = setup(false);
  const release = Promise.withResolvers<undefined>();
  state.hold = release.promise.then(() => undefined);
  const first = state.place(31);
  const second = state.place(32);
  await settle();
  expect(state.delegations).toEqual(["", ""]);
  release.resolve(undefined);
  await Promise.all([first.done, second.done]);
  expect([first.placement.verified, second.placement.verified]).toEqual([true, true]);
});

// Kills: an opt-in whose first placement write does not delegate, whose second write does not
// wait for it, or whose later writes are not told to keep the unit within its accounting budget.
test("with the memory peak option the first placement write delegates before the next runs", async () => {
  const state = setup(true);
  const release = Promise.withResolvers<undefined>();
  state.hold = release.promise.then(() => undefined);
  const first = state.place(31);
  const second = state.place(32);
  await settle();
  expect(state.delegations).toEqual(["delegate"]);
  release.resolve(undefined);
  await Promise.all([first.done, second.done]);
  expect(state.delegations).toEqual(["delegate", "keep"]);
});

/** A placed invocation whose leaf counted 0.25 s of CPU and a 2048 KiB memory peak. */
async function placed(state: Setup): Promise<Placement> {
  const { placement, done } = state.place(31);
  await done;
  const leaf = `${unitCgroup.path}/${placement.leafName}`;
  state.host.files.set(`${leaf}/cpu.stat`, "usage_usec 250000\n");
  state.host.files.set(`${leaf}/memory.peak`, "2097152\n");
  return placement;
}

// Kills: reading, or reporting, the leaf's memory peak in a backend that did not opt in, where
// the caller must keep the wrapper's figure as it did before the option existed.
test("without the memory peak option usage reports the leaf's CPU and no memory peak", async () => {
  const state = setup(false);
  const placement = await placed(state);
  state.host.reads.length = 0;
  const usage: { cpuS: number; peakRssKiB?: number } = await state.boundary.usage(placement);
  expect(usage).toEqual({ cpuS: 0.25 });
  expect(state.host.reads.filter((path) => path.endsWith("/memory.peak"))).toEqual([]);
});

// Kills: an opt-in that still leaves the memory peak to the wrapper's figure.
test("with the memory peak option usage reports the leaf's CPU and memory peak", async () => {
  const state = setup(true);
  expect(await state.boundary.usage(await placed(state))).toEqual({ cpuS: 0.25, peakRssKiB: 2048 });
});

function entry(placement: Placement): Entry {
  return {
    generation: Symbol("generation"),
    kind: "terminal",
    wasLaunched: true,
    placement,
    state: "exited",
  };
}

function clearings(state: Setup): (string | undefined)[][] {
  return state.host.requests
    .filter(({ argv }) => !isPlacementWrite(argv) && argv.includes("cell-cgroup"))
    .map(({ argv }) => argv.slice(-2));
}

// Kills: clearing a stopped unit whose leaves are all gone in a backend that did not opt in. No
// such unit was ever delegated, and before the option existed its reap ran no command.
test("without the memory peak option a reap clears only a unit that still has a leaf", async () => {
  const state = setup(false);
  state.host.files.set(`${unitCgroup.path}/cgroup.events`, "populated 0\n");
  const placement = await placed(state);
  const { leaf } = placement;
  delete placement.leaf;
  await state.boundary.clearAfterReap([entry(placement)]);
  expect(clearings(state)).toEqual([]);
  if (leaf) placement.leaf = leaf;
  await state.boundary.clearAfterReap([entry(placement)]);
  expect(clearings(state)).toEqual([[unitCgroup.path, ""]]);
});

// Kills: an opt-in that leaves a delegated unit's home and memory controller behind once its
// leaves are gone.
test("with the memory peak option a reap clears a unit whose leaves are all gone", async () => {
  const state = setup(true);
  state.host.files.set(`${unitCgroup.path}/cgroup.events`, "populated 0\n");
  const placement = await placed(state);
  delete placement.leaf;
  await state.boundary.clearAfterReap([entry(placement)]);
  expect(clearings(state)).toEqual([[unitCgroup.path, "1"]]);
});
