import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pid, ppid } from "node:process";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";
import { ProbeUnits } from "#linux-probe-unit";

import { PROBE_WORKSPACE } from "./fake-inspection.js";
import { cleanup, harness } from "./harness.js";

const TEST_TIMEOUT_MS = 30_000;
const READY_WAIT_MS = 10_000;

type State = Awaited<ReturnType<typeof harness>>;

let errors: Mock<typeof console.error>;
let state: State;

beforeEach(async () => {
  errors = spyOn(console, "error").mockImplementation(() => undefined);
  let probes = 0;
  state = await harness({
    workspaceSync: true,
    dependencyOptions: { idSource: (): string => `probe-${String(++probes)}` },
    internals: { run: run },
  });
  await mkdir(join(state.root, "units"));
  await engine();
});

afterEach(async () => {
  errors.mockRestore();
  await cleanup(state.root);
});

/** Runs the fake, whose inspection always names one workspace; each probe here has its own. */
async function run(request: CommandRequest): Promise<CommandResult> {
  const result = await runWithDeadline(request);
  if (request.argv[7] === "--filter" && existsSync(join(state.root, "cut-listing"))) {
    await Bun.file(join(state.root, "cut-listing")).delete();
    return { ...result, streamsClosedByBound: true };
  }
  if (request.argv[5] !== "inspect") return result;
  const inspected = new TextDecoder().decode(result.stdout);
  const workspace = (request.argv[6] ?? "").replace("cell.", "");
  const stdout = new TextEncoder().encode(inspected.replaceAll(PROBE_WORKSPACE, workspace));
  return { ...result, stdout };
}

/** Bounds a create that marks itself stuck, once its client runs, to a short deadline. */
async function runWithDeadline(request: CommandRequest): Promise<CommandResult> {
  const root = dirname(dirname(request.argv[0] ?? ""));
  if (request.argv[5] !== "create" || !existsSync(join(root, "stuck")))
    return await runPodmanProcess(request);
  return await runPodmanProcess({
    ...request,
    timeoutMs: 300,
    trackExit: (exit, client): void => {
      const start = performance.now();
      while (!existsSync(join(root, "ready"))) {
        if (performance.now() - start > READY_WAIT_MS) throw new Error("the client never started");
        Bun.sleepSync(5);
      }
      request.trackExit?.(exit, client);
    },
  });
}

/** An engine that keeps a file per unit; each argument replaces the start of one command. */
async function engine({ create = ":", remove = ":", list = ":" } = {}): Promise<void> {
  const units = join(state.root, "units");
  await writeFile(
    join(state.root, "podman-hook"),
    `case "$5 $7" in
      create*) ${create}
        : > '${units}/'"$7" ;;
      rm*) for unit; do :; done; ${remove}; /bin/rm -f '${units}/'"$unit" ;;
      "ps --filter") echo 1 >> '${state.root}/listed'; ${list}; /bin/ls '${units}'; exit 0 ;;
    esac\n`,
  );
}

const flag = (name: string): Promise<void> => writeFile(join(state.root, name), "");
const own = (probe: number): string => `p${String(pid)}-probe-${String(probe)}`;
const units = async (): Promise<string[]> => (await readdir(join(state.root, "units"))).sort();
const workspaces = async (): Promise<string[]> =>
  (await readdir(join(state.root, "workspaces"))).sort();

/** Leaves a unit and a workspace with content, as a process that ended during a probe does. */
async function leave(id: string): Promise<void> {
  await flag(join("units", `cell.probe-${id}`));
  await mkdir(join(state.root, "workspaces", `probe-${id}`));
  await flag(join("workspaces", `probe-${id}`, "file"));
}

async function eventually(done: () => boolean): Promise<void> {
  const deadline = performance.now() + READY_WAIT_MS;
  while (!done()) {
    if (performance.now() > deadline) throw new Error("the condition never held");
    await Bun.sleep(10);
  }
}

async function exitedPid(): Promise<number> {
  const child = Bun.spawn(["/usr/bin/true"]);
  await child.exited;
  return child.pid;
}

const removal = (id: string): string => `rm\n--force\n--volumes\n--time\n0\ncell.probe-${id}\n`;
const volumeRemoval = (id: string): string =>
  `volume\nremove\ncell.probe-${id}-tmp\ncell.probe-${id}-home\n`;
const calls = (): Promise<string> => readFile(state.argvLog, "utf8");

// Kills: a probe that takes any failed create for proof that no container was made.
test("a probe whose create client is killed removes the unit the create made", async () => {
  await engine({ create: `: > '${state.root}/units/'"$7"; kill -KILL $$` });
  expect(await state.backend.probe()).toMatchObject({ available: false });
  expect(await units()).toEqual([]);
  expect(await workspaces()).toEqual([]);
  expect(await calls()).toContain(volumeRemoval(own(1)));
  await engine();
  expect(await state.backend.probe()).toMatchObject({ available: true });
});

// Kills: giving up the unit, or its workspace, when a removal ran before the create was over, and
// a later probe that does not remove what is still to be proven gone.
test(
  "a probe whose create outlives its deadline keeps its claim until a later probe removes it",
  async () => {
    await flag("stuck");
    await engine({
      create: `trap : TERM; : > '${state.root}/ready'
        while [ ! -e '${state.root}/finish' ]; do
          [ -d '${state.root}' ] || exit 0
          /bin/sleep 0.02
        done`,
    });
    expect(await state.backend.probe()).toMatchObject({ available: false });
    expect(await workspaces()).toEqual([`probe-${own(1)}`]);
    expect(await calls()).toContain(removal(own(1)));
    await flag("finish");
    await eventually(() => existsSync(join(state.root, "units", `cell.probe-${own(1)}`)));
    await Bun.file(join(state.root, "stuck")).delete();
    await engine();
    expect(await state.backend.probe()).toMatchObject({ available: true });
    expect(await units()).toEqual([]);
    expect(await workspaces()).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

// Kills: removing by name after the engine itself refused the create, or leaving the volumes and
// the workspace that were made for it.
test("a probe whose create is refused removes its volumes and workspace but no unit", async () => {
  await engine({ create: "exit 125" });
  expect(await state.backend.probe()).toMatchObject({ available: false });
  const log = await calls();
  expect(log).not.toContain(removal(own(1)));
  expect(log).toContain(volumeRemoval(own(1)));
  expect(await workspaces()).toEqual([]);
});

// Kills: a claim or a workspace kept when the volumes of a probe unit could not be created.
test("a probe whose volume create fails leaves nothing and creates no unit", async () => {
  await writeFile(join(state.root, "volume-create-fail"), `cell.probe-${own(1)}-home`);
  expect(await state.backend.probe()).toMatchObject({ available: false });
  const log = await calls();
  expect(log).not.toMatch(/^create\n--name$/mu);
  expect(log).toContain(volumeRemoval(own(1)));
  expect(await workspaces()).toEqual([]);
});

// Kills: a first probe that does not clear what ended processes left before it creates its own
// unit, or one that also removes what a live process or an unknown one owns.
test("the first probe removes the units of ended processes only", async () => {
  const ended = await exitedPid();
  const kept = [`p${String(ppid)}-other`, "unnumbered"];
  const left = [`p${String(ended)}-one`, `p${String(pid)}-earlier`];
  for (const id of [...kept, ...left]) await leave(id);
  await writeFile(
    join(state.root, "dangling-volumes"),
    `cell.probe-p${String(ppid)}-other-tmp\ncell.probe-p${String(ended)}-two-tmp\n`,
  );
  expect(await state.backend.probe()).toMatchObject({ available: true });
  const log = await calls();
  const created = log.indexOf("\ncreate\n--name\n");
  expect(created).toBeGreaterThan(0);
  for (const id of left) {
    expect(log.indexOf(removal(id))).toBeGreaterThan(0);
    expect(log.indexOf(removal(id))).toBeLessThan(created);
  }
  expect(await units()).toEqual(kept.map((id) => `cell.probe-${id}`).sort());
  expect(await workspaces()).toEqual(kept.map((id) => `probe-${id}`).sort());
  for (const id of kept) expect(log).not.toContain(removal(id));
  expect(log).toContain(`cell.probe-p${String(ended)}-two-tmp`);
  expect(log).not.toContain(`cell.probe-p${String(ppid)}-other-tmp`);
});

// Kills: a backend whose every probe lists units again although none of an earlier process is left.
test("a listing that finds no unit of a numbered process is the last one", async () => {
  await leave("unnumbered");
  expect(await state.backend.probe()).toMatchObject({ available: true });
  expect(await state.backend.probe()).toMatchObject({ available: true });
  expect(errors).not.toHaveBeenCalled();
  expect(await readFile(join(state.root, "listed"), "utf8")).toBe("1\n");
  expect(await units()).toEqual(["cell.probe-unnumbered"]);
});

// Kills: a sweep that takes the unit of an overlapping probe of the same process for a leftover.
test(
  "a probe leaves the unit of an overlapping probe alone",
  async () => {
    // A live process's unit keeps every probe looking.
    await leave(`p${String(ppid)}-other`);
    await engine({
      create: `case "$7" in *probe-1) : > '${state.root}/entered'
        while [ ! -e '${state.root}/finish' ] && [ -d '${state.root}' ]; do /bin/sleep 0.02; done
      esac`,
    });
    const first = state.backend.probe();
    try {
      await eventually(() => existsSync(join(state.root, "entered")));
      expect(await state.backend.probe()).toMatchObject({ available: true });
      expect(await calls()).not.toContain(removal(own(1)));
      expect(await workspaces()).toContain(`probe-${own(1)}`);
    } finally {
      await flag("finish");
      expect(await first).toMatchObject({ available: true });
    }
    expect(await units()).toEqual([`cell.probe-p${String(ppid)}-other`]);
  },
  TEST_TIMEOUT_MS,
);

// Kills: a listing that failed taken for an empty one, or one that refuses the backend.
test("a failed listing is logged and repeated by the next probe", async () => {
  const id = `p${String(await exitedPid())}-one`;
  await leave(id);
  await engine({ list: "exit 125" });
  expect(await state.backend.probe()).toMatchObject({ available: true });
  expect(await workspaces()).toEqual([`probe-${id}`]);
  expect(errors.mock.calls).toEqual([["probe unit sweep failed: Podman container listing failed"]]);
  await engine();
  expect(await state.backend.probe()).toMatchObject({ available: true });
  expect(await units()).toEqual([]);
  expect(await workspaces()).toEqual([]);
});

// Kills: taking a listing whose output was cut off while it was still open for a complete one.
test("a listing whose output was cut off is logged and repeated by the next probe", async () => {
  const id = `p${String(await exitedPid())}-one`;
  await leave(id);
  await flag("cut-listing");
  await engine({ list: "exit 0" });
  expect(await state.backend.probe()).toMatchObject({ available: true });
  expect(errors.mock.calls).toEqual([["probe unit sweep failed: Podman container listing failed"]]);
  await engine();
  expect(await state.backend.probe()).toMatchObject({ available: true });
  expect(await units()).toEqual([]);
  expect(await workspaces()).toEqual([]);
});

// Kills: probes that go on creating units while the engine removes none.
test(
  "probes create no more units while several are not proven removed",
  async () => {
    await engine({ remove: "exit 125" });
    for (let probe = 0; probe < 3; probe++)
      expect(await state.backend.probe()).toMatchObject({ available: false });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "Podman probe units of earlier probes are not proven removed",
    });
    expect(await units()).toHaveLength(3);
    expect(await workspaces()).toHaveLength(3);
    await engine();
    expect(await state.backend.probe()).toMatchObject({ available: true });
    expect(await units()).toEqual([]);
    expect(await workspaces()).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

// Kills: a limit that sees a unit only once its removal has failed, so that probes which overlap
// create more units than it allows, or a refusal that calls units in use not proven removed.
test(
  "the units of probes that still run count towards the limit",
  async () => {
    await engine({
      create: `: > '${state.root}/entered-'"$7"
        while [ ! -e '${state.root}/finish' ] && [ -d '${state.root}' ]; do /bin/sleep 0.02; done`,
    });
    const running = [1, 2, 3].map(() => state.backend.probe());
    try {
      await eventually(() =>
        [1, 2, 3].every((n) => existsSync(join(state.root, `entered-cell.probe-${own(n)}`))),
      );
      expect(await state.backend.probe()).toEqual({
        available: false,
        detail: "Podman probe units of other probes are still in use",
      });
      expect(await workspaces()).toHaveLength(3);
    } finally {
      await flag("finish");
      for (const probe of await Promise.all(running)) expect(probe.available).toBe(true);
    }
    expect(await state.backend.probe()).toMatchObject({ available: true });
    expect(await workspaces()).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

// Kills: a limit that sees a unit only once its workspace is made, so that opens started together
// all pass it, or one that never gives back the place of an open that failed.
test("units that are still being opened count towards the limit", async () => {
  const gone = { removed: true } as const;
  const workspaceRoot = join(state.root, "workspaces");
  const opener = new ProbeUnits({
    run: (): Promise<never> => Promise.reject(new Error("no command is expected to matter")),
    base: (argv): CommandRequest => ({ argv, env: {} }),
    workspaceRoot,
    remove: (): Promise<typeof gone> => Promise.resolve(gone),
    removeProbeWorkspace: async (path): Promise<typeof gone> => {
      await rm(path, { recursive: true });
      return gone;
    },
  });
  const open = async (...ids: string[]): Promise<string[]> => {
    const results = await Promise.allSettled(ids.map((id) => opener.open(id)));
    for (const result of results)
      if (result.status === "fulfilled") await opener.discard(result.value);
    return results.map((result) =>
      result.status === "fulfilled" ? "open" : String(result.reason),
    );
  };
  const refused = "Error: Podman probe units of other probes are still in use";
  expect(await open("a", "b", "c", "d")).toEqual(["open", "open", "open", refused]);
  await flag(join("workspaces", `probe-p${String(pid)}-taken`));
  expect(await open("taken")).toEqual(["Error: workspace directory could not be created"]);
  expect(await open("e", "f", "g", "h")).toEqual(["open", "open", "open", refused]);
});
