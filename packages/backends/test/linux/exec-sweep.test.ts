import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  type LinuxBackendInternals,
  runPodmanProcess,
} from "#linux-backend";

import { cleanup, harness, limits } from "./harness.js";
import { invocationProc } from "./invocation-fixture.js";

const leaseId = "exec-sweep";
const args = {
  leaseId,
  execId: "invocation",
  argv: ["tool"] as const,
  cwd: ".",
  env: {},
  stdin: null,
  limits,
  signal: new AbortController().signal,
};

type State = Awaited<ReturnType<typeof harness>>;

async function open({ backend, root }: State): Promise<void> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
}

/** Each invocation leaf the fake Podman was asked to create, in launch order. */
async function leaves(argvLog: string): Promise<string[]> {
  return [...new Set((await readFile(argvLog, "utf8")).match(/^invoke-[\da-f-]+$/gm))];
}

type ProcReader = Required<
  Pick<
    NonNullable<LinuxBackendInternals["invocationProc"]>,
    "listProc" | "ownsProcess" | "readText"
  >
>;

/** The shared fixture's reader of the fake /proc and cgroup files under `root`. */
function fixtureProc(root: string): ProcReader {
  const { listProc, ownsProcess, readText } = invocationProc(root);
  if (listProc === undefined || ownsProcess === undefined || readText === undefined)
    throw new Error("expected the fixture's proc reader");
  return { listProc, ownsProcess, readText };
}

interface CountingProc {
  /** Set once the harness has made its root, before the first exec. */
  root: string;
  readonly proc: ProcReader;
  /** How often the population of `leaf` has been read so far. */
  readonly reads: (leaf: string) => number;
  /** Holds the next population read of `leaf` until `release` is called. */
  readonly hold: (leaf: string) => { readonly entered: Promise<undefined>; release(): void };
}

/** The fixture's cgroup reader, counting each leaf's population reads and holding one on request. */
function countingProc(): CountingProc {
  const counts = new Map<string, number>();
  const holds = new Map<string, { entered: () => void; gate: Promise<undefined> }>();
  const state: CountingProc = {
    root: "",
    proc: {
      listProc: async () => await fixtureProc(state.root).listProc(),
      ownsProcess: async (pid) => await fixtureProc(state.root).ownsProcess(pid),
      readText: async (path, limit) => {
        const leaf = /\/(invoke-[^/]+)\/cgroup\.events$/.exec(path)?.[1] ?? "";
        counts.set(leaf, (counts.get(leaf) ?? 0) + 1);
        const hold = holds.get(leaf);
        holds.delete(leaf);
        hold?.entered();
        await hold?.gate;
        return await fixtureProc(state.root).readText(path, limit);
      },
    },
    reads: (leaf) => counts.get(leaf) ?? 0,
    hold: (leaf) => {
      const entered = Promise.withResolvers<undefined>();
      const gate = Promise.withResolvers<undefined>();
      holds.set(leaf, {
        entered: (): void => {
          entered.resolve(undefined);
        },
        gate: gate.promise,
      });
      return {
        entered: entered.promise,
        release: (): void => {
          gate.resolve(undefined);
        },
      };
    },
  };
  return state;
}

// Kills: starting a second sweep of a lease while one is still reclaiming, which reads every leaf
// the first sweep has already checked once more at each exec that arrives meanwhile.
test("an exec starts no sweep while the lease's last sweep is still reclaiming", async () => {
  const counting = countingProc();
  const state = await harness({ internals: { invocationProc: counting.proc } });
  counting.root = state.root;
  let held: ReturnType<CountingProc["hold"]> | undefined;
  try {
    await open(state);
    await state.backend.spawnIn({ ...args, execId: "first" });
    await state.backend.spawnIn({ ...args, execId: "second" });
    const [first = "", second = ""] = await leaves(state.argvLog);
    held = counting.hold(second);
    const before = counting.reads(first);
    await state.backend.spawnIn({ ...args, execId: "third" });
    await held.entered;
    await state.backend.spawnIn({ ...args, execId: "fourth" });
    expect(counting.reads(first) - before).toBe(1);
  } finally {
    held?.release();
    await cleanup(state.root);
  }
});

// Kills: sweeping the leaves of invocations whose results were not collected, which reads an
// interrupted invocation's cgroup at every later exec, and removes it once empty, instead of
// leaving it to the workspace sync check that decides whether its stop is still unproven.
test("an exec's sweep leaves an interrupted invocation's leaf alone", async () => {
  let interrupted = false;
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    const result = await runPodmanProcess(request);
    if (!request.argv.includes("setsid") || interrupted) return result;
    interrupted = true;
    return { ...result, code: 137 };
  };
  const counting = countingProc();
  const state = await harness({ internals: { run, invocationProc: counting.proc } });
  counting.root = state.root;
  try {
    await open(state);
    expect((await state.backend.spawnIn({ ...args, execId: "interrupted" })).code).toBe(137);
    const [leaf = ""] = await leaves(state.argvLog);
    const before = counting.reads(leaf);
    expect((await state.backend.spawnIn({ ...args, execId: "next" })).code).toBe(0);
    expect(counting.reads(leaf) - before).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});
