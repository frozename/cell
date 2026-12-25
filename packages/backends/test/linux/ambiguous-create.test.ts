import { UnitRemovalUnproven } from "@cell/executor";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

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

/** The client ends as soon as it is asked to and creates nothing. */
const STOPS = (): string => "exec /bin/sleep 30";
/** The client ignores the request to stop, and creates the container once `finish` exists. */
const FINISHES_LATE = (root: string): string => `trap : TERM
  while [ ! -e '${root}/finish' ]; do /bin/sleep 0.02; done
  : > '${root}/container'; exit 0`;
/** The client is killed; the process it started creates the container once `finish` exists. */
const LEAVES_A_PROCESS = (root: string): string => `(
    while [ ! -e '${root}/finish' ]; do /bin/sleep 0.02; done
    : > '${root}/container'
  ) & kill -KILL $$`;

/** Runs the real client, bounding a lease unit's create to a short deadline. */
async function run(request: CommandRequest): Promise<CommandResult> {
  return await runPodmanProcess(
    request.argv[5] === "create" ? { ...request, timeoutMs: 300 } : request,
  );
}

async function engine(
  create: (root: string) => string,
  settings: Parameters<typeof harness>[0] = {},
): Promise<State> {
  const state = await harness({ workspaceSync: true, internals: { run }, ...settings });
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
  ["times out", STOPS],
  ["is killed", (): string => "kill -KILL $$"],
  ["crashes", (): string => "exit 2"],
] as const)(
  "a creation that %s is an ordinary failure once its unit is gone",
  async (_case, end) => {
    const state = await engine(end);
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
);

// Kills: removing by name, or retiring the slot, after the engine itself refused the creation or
// its client could not run.
test.each([125, 126, 127])("a creation refused with exit code %d removes nothing", async (code) => {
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
});

// Kills: treating a client that never started like one that may have created the container, or a
// runner that lost a started client like one that never started it.
test.each([
  ["never started", "/nonexistent/podman", 0],
  ["was lost after it started", undefined, 1],
] as const)(
  "a creation whose client %s is handled by whether it ran",
  async (_case, path, expected) => {
    const state = await engine(() => "exit 0", {
      internals: {
        run: async (request): Promise<CommandResult> => {
          if (request.argv[5] !== "create") return await runPodmanProcess(request);
          await runPodmanProcess(
            path === undefined ? request : { ...request, argv: [path, ...request.argv.slice(1)] },
          );
          throw new Error("client output lost");
        },
      },
    });
    try {
      const lease = runtime(state, await workspace(state));
      expect(await lease.start()).toMatchObject({ ok: false });
      expect(await removals(state.argvLog)).toBe(expected);
      expect(lease.isRetired()).toBe(false);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: accepting a removal as proof while the creation can still finish, or giving up after it,
// so that a container created later is never removed.
test("a container created after the first removal is removed by a later termination", async () => {
  const state = await engine(FINISHES_LATE);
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
    await writeFile(join(state.root, "finish"), "");
    await cleanup(state.root);
  }
});

// Kills: taking the exit of a killed client for the end of the creation while a process it
// started still holds its output.
test("a process that outlives its killed client keeps the removal unproven", async () => {
  const state = await engine(LEAVES_A_PROCESS);
  try {
    const lease = runtime(state, await workspace(state));
    expect(await lease.start()).toMatchObject({ ok: false });
    expect(lease.isCleanupUnproven()).toBe(true);
    await finish(state);
    await lease.terminate("released");
    expect(await published(state)).toBe(false);
    expect(lease.isCleanupUnproven()).toBe(true);
  } finally {
    await writeFile(join(state.root, "finish"), "");
    await cleanup(state.root);
  }
});

// Kills: reporting a removal the engine refused as an ordinary failure, or offering no way to ask
// for it again.
test("a refused removal of an ambiguous creation is retried until it is proven", async () => {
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
});

// Kills: creating again under the name while the earlier creation can still finish, or a removal
// offered with the failure that runs again after another caller's release has proven it.
test("an unproven creation holds its lease id until a release proves the removal", async () => {
  const state = await engine(FINISHES_LATE);
  try {
    const { backend } = state;
    const options = {
      leaseId,
      kind: "check",
      limits,
      workspaceRoot: await workspace(state),
    } as const;
    const error: unknown = await backend.createLease(options).catch((failure: unknown) => failure);
    if (!(error instanceof UnitRemovalUnproven)) throw new Error("the creation offered no removal");
    expect(await rejectionReason(backend.createLease(options))).toContain("slot must be retired");
    expect(await creates(state)).toBe(1);
    expect(await rejectionReason(backend.releaseUnit(leaseId))).toContain("slot must be retired:");
    await finish(state);
    await backend.releaseUnit(leaseId);
    expect(await published(state)).toBe(false);
    const proven = await removals(state.argvLog);
    await error.removeUnit();
    expect(await removals(state.argvLog)).toBe(proven);
  } finally {
    await writeFile(join(state.root, "finish"), "");
    await cleanup(state.root);
  }
});

// Kills: a creation that a release joined reporting that release's failure without the removal the
// lease's owner needs to ask for it again.
test("a release queued behind an unproven creation leaves the removal to its owner", async () => {
  const state = await engine(FINISHES_LATE);
  try {
    const { backend } = state;
    const creating = backend
      .createLease({ leaseId, kind: "check", limits, workspaceRoot: await workspace(state) })
      .catch((failure: unknown) => failure);
    while ((await creates(state)) === 0) await Bun.sleep(5);
    expect(await rejectionReason(backend.releaseUnit(leaseId))).toContain("slot must be retired:");
    expect(await creating).toBeInstanceOf(UnitRemovalUnproven);
  } finally {
    await writeFile(join(state.root, "finish"), "");
    await cleanup(state.root);
  }
});

// Kills: deleting the workspace of a directly created unit whose container may still appear with
// that workspace bound.
test.each([
  ["kept while the creation can still finish", FINISHES_LATE, true],
  ["removed once the unit is gone", STOPS, false],
] as const)("a direct creation's workspace is %s", async (_case, create, kept) => {
  const state = await engine(create);
  try {
    const args = { leaseId, kind: "check", limits, image } as const;
    expect(await rejectionReason(state.backend.createUnit(args))).not.toBe("resolved");
    const path = join(state.root, "workspaces", leaseId);
    expect(existsSync(path)).toBe(kept);
  } finally {
    await writeFile(join(state.root, "finish"), "");
    await cleanup(state.root);
  }
});

// Kills: putting a lease back to having no container while its first create can still finish, so
// the next first use creates over it.
test("a first use whose creation can still finish retires the lease until its release", async () => {
  const state = await engine(FINISHES_LATE, { dependencyOptions: { lazyLeaseContainer: true } });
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
    await writeFile(join(state.root, "finish"), "");
    await cleanup(state.root);
  }
});
