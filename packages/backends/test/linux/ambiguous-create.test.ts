import { UnitRemovalUnproven } from "@cell/executor";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import {
  leaseId,
  removals,
  repairEngine,
  runtime,
  type State,
  workspace,
} from "./failed-create-fixture.js";
import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

const TEST_TIMEOUT_MS = 30_000;
const READY_WAIT_MS = 10_000;

/** Waits for `finish`, then creates the container; ends by itself once the test's root is gone. */
const finishesLater = (root: string): string => `while [ ! -e '${root}/finish' ]; do
    [ -d '${root}' ] || exit 0
    /bin/sleep 0.02
  done
  : > '${root}/container'`;
/** The client ends as soon as it is asked to and creates nothing. */
const STOPS = (root: string): string => `: > '${root}/ready'; exec /bin/sleep 30`;
/** The client ignores the request to stop, and creates the container once `finish` exists. */
const FINISHES_LATE = (root: string): string => `trap : TERM
  : > '${root}/ready'
  ${finishesLater(root)}; exit 0`;
/** The client ends; the process it started creates the container once `finish` exists. */
const leavesAProcess =
  (end: string) =>
  (root: string): string =>
    `( ${finishesLater(root)} ) & ${end}`;
/** The client ends when asked to stop; the process it started goes on. */
const STOPS_WITHOUT_ITS_PROCESS = (root: string): string =>
  leavesAProcess(`: > '${root}/ready'; wait`)(root);

/**
 * Runs the real client, bounding a lease unit's create to a short deadline. The runner exposes the
 * client before it starts the deadline, so blocking there until the client is ready keeps a slow
 * host from spending the deadline on the client's start.
 */
async function runWithDeadline(request: CommandRequest): Promise<CommandResult> {
  if (request.argv[5] !== "create") return await runPodmanProcess(request);
  const ready = join(dirname(dirname(request.argv[0] ?? "")), "ready");
  return await runPodmanProcess({
    ...request,
    timeoutMs: 300,
    trackExit: (exit, pid): void => {
      const start = performance.now();
      while (!existsSync(ready)) {
        if (performance.now() - start > READY_WAIT_MS) throw new Error("the client never started");
        Bun.sleepSync(5);
      }
      request.trackExit?.(exit, pid);
    },
  });
}

async function engine(
  create: (root: string) => string,
  settings: Parameters<typeof harness>[0] = {},
): Promise<State> {
  const state = await harness({ workspaceSync: true, ...settings });
  const { root } = state;
  await writeFile(
    join(root, "podman-hook"),
    `case "$5" in
      create) /usr/bin/printf '%s\\n' "$@" >> '${root}/creates'
        ${create(root)} ;;
      rm) /bin/rm -f '${root}/container' ;;
    esac\n`,
  );
  return state;
}

/** An engine whose create does not end before its deadline. */
async function stuckEngine(
  create: (root: string) => string,
  settings: Parameters<typeof harness>[0] = {},
): Promise<State> {
  return await engine(create, { internals: { run: runWithDeadline }, ...settings });
}

async function creates({ root }: State): Promise<number> {
  const log = await readFile(join(root, "creates"), "utf8").catch(() => "");
  return log.split(`create\n--name\ncell-${leaseId}\n`).length - 1;
}

async function published({ root }: State): Promise<boolean> {
  return await Bun.file(join(root, "container")).exists();
}

/** Lets the pending creation end, and waits until its container exists. */
async function finish(state: State): Promise<void> {
  await writeFile(join(state.root, "finish"), "");
  while (!(await published(state))) await Bun.sleep(10);
}

// Kills: a creation without the engine's answer that asks for no removal, or that retires the slot
// although its client has ended and the removal has shown that no container is left.
test.each([
  ["times out", STOPS, stuckEngine],
  ["is killed", (): string => "kill -KILL $$", engine],
  ["crashes", (): string => "exit 2", engine],
] as const)(
  "a creation that %s is an ordinary failure once its unit is gone",
  async (_case, end, start) => {
    const state = await start(end);
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(await removals(state.argvLog)).toBe(1);
      expect(lease.isRetired()).toBe(false);
      expect(lease.isCleanupUnproven()).toBe(false);
      await repairEngine(state);
      const next = runtime(state, await workspace(state));
      expect(await next.start()).toMatchObject({ ok: true });
      await next.terminate("released");
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: removing by name, or retiring the slot, after the engine itself refused the creation or
// its client could not run.
test.each([125, 126, 127])(
  "a creation refused with exit code %d removes nothing",
  async (code) => {
    const state = await engine(() => `exit ${String(code)}`);
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(await removals(state.argvLog)).toBe(0);
      expect(lease.isRetired()).toBe(false);
      expect(lease.isCleanupUnproven()).toBe(false);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: treating a client that never started like one that may have created the container, by
// knowing only some of the errors a launch can fail with; or a runner that lost a started client
// like one that never started it.
test.each([
  [
    "is missing",
    async (request: CommandRequest): Promise<CommandResult> =>
      await runPodmanProcess({
        ...request,
        argv: ["/nonexistent/podman", ...request.argv.slice(1)],
      }),
    0,
  ],
  [
    "finds no free descriptor",
    async (): Promise<CommandResult> =>
      await Promise.reject(
        Object.assign(new Error("too many open files"), { code: "EMFILE", syscall: "socketpair" }),
      ),
    0,
  ],
  [
    "is refused before its launch",
    async (request: CommandRequest): Promise<CommandResult> =>
      await runPodmanProcess({ ...request, signal: AbortSignal.abort() }),
    0,
  ],
  [
    "is lost after it started",
    async (request: CommandRequest): Promise<CommandResult> => {
      await runPodmanProcess(request);
      throw new Error("client output lost");
    },
    1,
  ],
] as const)(
  "a creation whose client %s is handled by whether it ran",
  async (_case, create, expected) => {
    const state = await engine(() => "exit 0", {
      internals: {
        run: async (request): Promise<CommandResult> =>
          await (request.argv[5] === "create" ? create(request) : runPodmanProcess(request)),
      },
    });
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(await removals(state.argvLog)).toBe(expected);
      expect(lease.isRetired()).toBe(false);
      expect(lease.isCleanupUnproven()).toBe(false);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: accepting a removal as proof while the creation can still finish, or giving up after it,
// so that a container created later is never removed.
test(
  "a container created after the first removal is removed by a later termination",
  async () => {
    const state = await stuckEngine(FINISHES_LATE);
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(await removals(state.argvLog)).toBe(1);
      expect(lease.isRetired()).toBe(true);
      expect(lease.isCleanupUnproven()).toBe(true);
      await lease.terminate("released");
      expect(await removals(state.argvLog)).toBe(2);
      expect(lease.isCleanupUnproven()).toBe(true);
      await finish(state);
      await lease.terminate("released");
      expect(await published(state)).toBe(false);
      expect(lease.isCleanupUnproven()).toBe(false);
      expect(lease.isRetired()).toBe(true);
      expect(await removals(state.argvLog)).toBe(3);
      await lease.terminate("released");
      expect(await removals(state.argvLog)).toBe(3);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: taking the client's exit for the end of the creation, for any way the client can end,
// while a process it started still holds its output.
test.each([
  ["is killed", leavesAProcess("kill -KILL $$"), engine],
  ["is terminated", leavesAProcess("kill -TERM $$"), engine],
  ["aborts", leavesAProcess("kill -ABRT $$"), engine],
  ["faults", leavesAProcess("kill -SEGV $$"), engine],
  ["crashes", leavesAProcess("exit 2"), engine],
  ["fails", leavesAProcess("exit 1"), engine],
  ["exits like a refusal", leavesAProcess("exit 125"), engine],
  ["is stopped at its deadline", STOPS_WITHOUT_ITS_PROCESS, stuckEngine],
] as const)(
  "a process that outlives a client that %s keeps the removal unproven",
  async (_case, create, start) => {
    const state = await start(create);
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(lease.isRetired()).toBe(true);
      expect(lease.isCleanupUnproven()).toBe(true);
      await finish(state);
      await lease.terminate("released");
      expect(await published(state)).toBe(false);
      expect(lease.isCleanupUnproven()).toBe(true);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: asking whether the creation is over only after the removal, so that a container published
// while the removal runs is taken for one the removal has covered.
test(
  "a creation that ends during a removal leaves that removal unproven",
  async () => {
    const state = await stuckEngine(FINISHES_LATE);
    const { root } = state;
    try {
      const hook = join(root, "podman-hook");
      const publishes = `if [ "$5" = rm ] && [ ! -e '${root}/finish' ]; then
        : > '${root}/finish'
        while [ ! -e '${root}/container' ]; do /bin/sleep 0.02; done
        exit 0
      fi\n`;
      await writeFile(hook, publishes + (await readFile(hook, "utf8")));
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(await published(state)).toBe(true);
      expect(lease.isRetired()).toBe(true);
      expect(lease.isCleanupUnproven()).toBe(true);
      await lease.terminate("released");
      expect(await published(state)).toBe(false);
      expect(lease.isCleanupUnproven()).toBe(false);
    } finally {
      await cleanup(root);
    }
  },
  TEST_TIMEOUT_MS,
);

const MENTIONS_A_NAME = "echo 'warning: layer already exists' >&2";

// Kills: taking an unrelated message of a creation that can still finish for the answer that
// another container holds the name, so that nothing removes the container it creates.
test.each([
  [
    "has not ended",
    (root: string): string => `${MENTIONS_A_NAME}; ${FINISHES_LATE(root)}`,
    stuckEngine,
  ],
  [
    "has only closed its output",
    (root: string): string => `${MENTIONS_A_NAME}; exec > /dev/null 2>&1; ${FINISHES_LATE(root)}`,
    stuckEngine,
  ],
  ["left a process", leavesAProcess(`${MENTIONS_A_NAME}; exit 1`), engine],
] as const)(
  "a creation that %s is no name conflict, whatever it printed",
  async (_case, create, start) => {
    const state = await start(create);
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(await removals(state.argvLog)).toBe(1);
      expect(lease.isRetired()).toBe(true);
      expect(lease.isCleanupUnproven()).toBe(true);
      await finish(state);
      await lease.terminate("released");
      expect(await published(state)).toBe(false);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

/** The client creates the container, prints an unrelated message, and ends as given. */
const endsAfterCreating =
  (end: string) =>
  (root: string): string =>
    `: > '${root}/container'; ${MENTIONS_A_NAME}; ${end}`;

// Kills: taking the message of a client that ended without the engine's refusal for the answer
// that another container holds the name, on an eager creation or on a lease's first use, so that
// the container it created stays.
test.each([
  ["is killed", "kill -KILL $$"],
  ["faults", "kill -SEGV $$"],
  ["crashes", "exit 2"],
  ["fails", "exit 1"],
] as const)(
  "a creation that %s is no name conflict, whatever it printed, and its unit is removed",
  async (_case, end) => {
    const eager = await engine(endsAfterCreating(end));
    try {
      const lease = runtime(eager, await workspace(eager));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(await removals(eager.argvLog)).toBe(1);
      expect(await published(eager)).toBe(false);
      expect(lease.isRetired()).toBe(false);
      expect(lease.isCleanupUnproven()).toBe(false);
    } finally {
      await cleanup(eager.root);
    }
    const lazy = await engine(endsAfterCreating(end), {
      dependencyOptions: { lazyLeaseContainer: true },
    });
    try {
      const { backend } = lazy;
      const workspaceRoot = await workspace(lazy);
      const unit = await backend.createLease({ leaseId, kind: "check", limits, workspaceRoot });
      const { signal } = new AbortController();
      const call = { leaseId, execId: "first", cwd: ".", env: {}, stdin: null, limits, signal };
      const first = await rejectionReason(backend.spawnIn({ ...call, argv: ["tool"] }));
      expect(first).not.toBe("resolved");
      expect(first).not.toContain("name conflict");
      expect(first).not.toContain("slot must be retired");
      expect(await removals(lazy.argvLog)).toBe(1);
      expect(await published(lazy)).toBe(false);
      await unit.cleanup();
    } finally {
      await cleanup(lazy.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: reporting a removal the engine refused as an ordinary failure, or offering no way to ask
// for it again.
test(
  "a refused removal of an ambiguous creation is retried until it is proven",
  async () => {
    const state = await engine(() => "exit 2", { removeFailure: true });
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(lease.isCleanupUnproven()).toBe(true);
      await writeFile(join(state.root, "podman-hook"), `if [ "$5" = rm ]; then exit 0; fi\n`);
      await lease.terminate("released");
      expect(lease.isCleanupUnproven()).toBe(false);
      expect(lease.isRetired()).toBe(true);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: creating again under the name while the earlier creation can still finish, or a removal
// offered with the failure that runs again after another caller's release has proven it.
test(
  "an unproven creation holds its lease id until a release proves the removal",
  async () => {
    const state = await stuckEngine(FINISHES_LATE);
    try {
      const { backend } = state;
      const options = {
        leaseId,
        kind: "check",
        limits,
        workspaceRoot: await workspace(state),
      } as const;
      const error: unknown = await backend
        .createLease(options)
        .catch((failure: unknown) => failure);
      if (!(error instanceof UnitRemovalUnproven))
        throw new Error("the creation offered no removal");
      expect(await rejectionReason(backend.createLease(options))).toContain("slot must be retired");
      expect(await creates(state)).toBe(1);
      expect(await rejectionReason(backend.releaseUnit(leaseId))).toContain(
        "slot must be retired:",
      );
      await finish(state);
      await backend.releaseUnit(leaseId);
      expect(await published(state)).toBe(false);
      const proven = await removals(state.argvLog);
      await error.removeUnit();
      expect(await removals(state.argvLog)).toBe(proven);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: a creation that a release joined reporting that release's failure without the removal the
// lease's owner needs to ask for it again.
test(
  "a release queued behind an unproven creation leaves the removal to its owner",
  async () => {
    const state = await stuckEngine(FINISHES_LATE);
    try {
      const { backend } = state;
      const creating = backend
        .createLease({ leaseId, kind: "check", limits, workspaceRoot: await workspace(state) })
        .catch((failure: unknown) => failure);
      while ((await creates(state)) === 0) await Bun.sleep(5);
      expect(await rejectionReason(backend.releaseUnit(leaseId))).toContain(
        "slot must be retired:",
      );
      expect(await creating).toBeInstanceOf(UnitRemovalUnproven);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: deleting the workspace of a directly created unit whose container may still appear with
// that workspace bound.
test.each([
  ["kept while the creation can still finish", FINISHES_LATE, true],
  ["removed once the unit is gone", STOPS, false],
] as const)(
  "a direct creation's workspace is %s",
  async (_case, create, kept) => {
    const state = await stuckEngine(create);
    try {
      const args = { leaseId, kind: "check", limits, image } as const;
      expect(await rejectionReason(state.backend.createUnit(args))).not.toBe("resolved");
      const path = join(state.root, "workspaces", leaseId);
      expect(existsSync(path)).toBe(kept);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: putting a lease back to having no container while its first create can still finish, so
// the next first use creates over it.
test(
  "a first use whose creation can still finish retires the lease until its release",
  async () => {
    const state = await stuckEngine(FINISHES_LATE, {
      dependencyOptions: { lazyLeaseContainer: true },
    });
    try {
      const { backend } = state;
      const unit = await backend.createLease({
        leaseId,
        kind: "check",
        limits,
        workspaceRoot: await workspace(state),
      });
      const { signal } = new AbortController();
      const call = { leaseId, execId: "first", cwd: ".", env: {}, stdin: null, limits, signal };
      const first = { ...call, argv: ["tool"] } as const;
      expect(await rejectionReason(backend.spawnIn(first))).toContain("slot must be retired:");
      expect(await rejectionReason(backend.spawnIn(first))).toContain("slot must be retired:");
      expect(await creates(state)).toBe(1);
      expect(await rejectionReason(unit.cleanup())).toContain("slot must be retired:");
      await finish(state);
      await unit.cleanup();
      expect(await published(state)).toBe(false);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: removing by name after a first create that made no container, which retires the lease when
// that removal fails too; leaving the lease without its mark or unable to create again; or keeping
// the volumes of that creation, which nothing holds, from the orphan sweep.
test.each([
  ["the engine refuses", "create|rm", true],
  ["has no volumes", "volume|rm", true],
  ["never starts", "create|rm", false],
  ["cannot start on its volumes", "volume|rm", false],
] as const)(
  "a first use whose creation %s removes nothing and can be repeated",
  async (_case, failing, launches) => {
    const failingVerbs = new Set(failing.split("|"));
    const commands: string[] = [];
    let short = !launches;
    const state = await harness({
      workspaceSync: true,
      dependencyOptions: { lazyLeaseContainer: true },
      internals: {
        run: async (request): Promise<CommandResult> => {
          const verb = request.argv[5] ?? "";
          commands.push(request.argv.slice(5).join(" "));
          if (short && failingVerbs.has(verb))
            throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
          return await runPodmanProcess(request);
        },
      },
    });
    try {
      const { backend, root } = state;
      await writeFile(join(root, "podman-hook"), `case "$5" in ${failing}) exit 125 ;; esac\n`);
      const workspaceRoot = await workspace(state);
      const unit = await backend.createLease({ leaseId, kind: "check", limits, workspaceRoot });
      const { signal } = new AbortController();
      const call = { leaseId, execId: "first", cwd: ".", env: {}, stdin: null, limits, signal };
      const first = { ...call, argv: ["tool"] } as const;
      const mark = join(root, "uncreated-leases", `cell-${leaseId}`);
      expect(await rejectionReason(backend.spawnIn(first))).not.toContain("slot must be retired");
      const removal = `rm --force --volumes --time 0 cell-${leaseId}`;
      expect(commands.filter((command) => command.startsWith("rm "))).toEqual([]);
      expect(existsSync(mark)).toBe(true);
      short = false;
      await repairEngine(state);
      await writeFile(join(root, "dangling-volumes"), `cell-${leaseId}-tmp\n`);
      await backend.probe();
      expect(commands).toContain(`volume remove cell-${leaseId}-tmp`);
      expect(await backend.spawnIn(first)).toMatchObject({ code: 0 });
      expect(existsSync(mark)).toBe(false);
      await unit.cleanup();
      expect(commands.filter((command) => command === removal)).toHaveLength(1);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: a failed eager creation that made no container and still claims its volumes, which keeps
// them from the orphan sweep: after a create client or a volume client that never started, or a
// volume removal that could not run after a refusal.
test.each([
  ["whose client never starts", /^create /u, 0],
  ["whose second volume cannot be made", /^volume create .*-home$/u, 0],
  ["whose volumes cannot be removed", /^volume remove /u, 125],
] as const)(
  "a creation %s leaves its volumes to the orphan sweep",
  async (_case, unlaunched, code) => {
    const commands: string[] = [];
    let short = true;
    const state = await engine(() => `exit ${String(code)}`, {
      internals: {
        run: async (request): Promise<CommandResult> => {
          const command = request.argv.slice(5).join(" ");
          if (short && unlaunched.test(command))
            throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
          commands.push(command);
          return await runPodmanProcess(request);
        },
      },
    });
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      const removal = `volume remove cell-${leaseId}-tmp`;
      expect(commands.filter((command) => command.startsWith("rm "))).toEqual([]);
      expect(commands).not.toContain(removal);
      short = false;
      await repairEngine(state);
      await writeFile(join(state.root, "dangling-volumes"), `cell-${leaseId}-tmp\n`);
      await state.backend.probe();
      expect(commands).toContain(removal);
    } finally {
      await cleanup(state.root);
    }
  },
  TEST_TIMEOUT_MS,
);

// Kills: giving up a unit's claim on its volumes while its creation can still have made the
// container, so that the orphan sweep takes volumes the container is about to use; or keeping the
// claim once the unit is proven gone.
test(
  "an ambiguous creation keeps its volumes from the orphan sweep until its unit is gone",
  async () => {
    const state = await harness({ workspaceSync: true });
    const { root, argvLog, backend } = state;
    try {
      await writeFile(
        join(root, "podman-hook"),
        `case "$5 \${10:-}" in
          "create "*) kill -KILL $$ ;;
          "rm cell-${leaseId}") exit 125 ;;
        esac\n`,
      );
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(lease.isCleanupUnproven()).toBe(true);
      await repairEngine(state);
      const volume = `cell-${leaseId}-tmp`;
      await writeFile(join(root, "dangling-volumes"), `${volume}\n`);
      const swept = async (): Promise<boolean> =>
        (await readFile(argvLog, "utf8")).includes(`volume\nremove\n${volume}\n`);
      await backend.probe();
      expect(await readFile(argvLog, "utf8")).toContain("volume\nls\n");
      expect(await swept()).toBe(false);
      await lease.terminate("released");
      expect(lease.isCleanupUnproven()).toBe(false);
      await writeFile(argvLog, "");
      await backend.probe();
      expect(await swept()).toBe(true);
    } finally {
      await cleanup(root);
    }
  },
  TEST_TIMEOUT_MS,
);
