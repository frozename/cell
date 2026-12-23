import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import { cleanup, harness, limits, rejectionReason } from "./harness.js";

const leaseId = "lease-generation";

type State = Awaited<ReturnType<typeof harness>>;
type Unit = Awaited<ReturnType<State["backend"]["createLease"]>>;

async function workspace(state: State): Promise<string> {
  const path = join(state.root, "workspaces", leaseId);
  await mkdir(path, { recursive: true });
  return path;
}

async function open(state: State): Promise<Unit> {
  return await state.backend.createLease({
    leaseId,
    kind: "terminal",
    limits,
    workspaceRoot: await workspace(state),
  });
}

async function exitCode(unit: Unit, execId: string): Promise<number> {
  const child = await unit.spawn({
    execId,
    argv: ["tool"],
    cwd: ".",
    env: {},
    stdin: new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.close();
      },
    }),
    limits,
    signal: new AbortController().signal,
  });
  return (await child.exited).rc;
}

/** Holds the first Podman command named `verb`, then answers it with `patch` applied. */
function holdVerb(
  verb: string,
  patch: Partial<CommandResult> = {},
): {
  readonly entered: Promise<undefined>;
  readonly resume: () => void;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
} {
  const entered = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  let held = false;
  return {
    entered: entered.promise,
    resume: (): void => {
      gate.resolve(undefined);
    },
    run: async (request): Promise<CommandResult> => {
      const result = await runPodmanProcess(request);
      if (held || request.argv[5] !== verb) return result;
      held = true;
      entered.resolve(undefined);
      await gate.promise;
      return { ...result, ...patch };
    },
  };
}

/** The leaf argument of each workload exec in the log: empty when the exec ran ungated. */
async function execLeaves(state: State): Promise<string[]> {
  const log = await readFile(state.argvLog, "utf8");
  return [...log.matchAll(/\ncell-exec\ncell-metrics-[^\n]+\n([^\n]*)\ntool\n/g)].map(
    (match) => match[1] ?? "",
  );
}

// Kills: assuming the invocation gate before any probe, or never enabling it after a probe passed.
test("the invocation gate is off until a probe proves it", async () => {
  const state = await harness({ gateFromProbe: true });
  try {
    const unit = await open(state);
    expect(await exitCode(unit, "before-probe")).toBe(0);
    await unit.cleanup();
    expect((await state.backend.probe()).detail).not.toContain("invocation isolation unavailable");
    expect(await exitCode(await open(state), "after-probe")).toBe(0);
    const leaves = await execLeaves(state);
    expect(leaves).toHaveLength(2);
    expect(leaves[0]).toBe("");
    expect(leaves[1]).not.toBe("");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: confining the workspace of a lease that cannot be created, so a bad workspace hides the
// conflict with the live lease.
test("a second create of a live lease reports the conflict before its workspace", async () => {
  const state = await harness();
  try {
    await open(state);
    const again = state.backend.createLease({
      leaseId,
      kind: "terminal",
      limits,
      workspaceRoot: join(state.root, "missing"),
    });
    expect(await rejectionReason(again)).toContain("isolation unit name conflict");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: starting a unit that a release took over while it was being created.
test("a lease released during its create is never started", async () => {
  const create = holdVerb("create");
  const state = await harness({ internals: { run: create.run } });
  try {
    const opening = rejectionReason(open(state));
    await create.entered;
    const releasing = state.backend.releaseUnit(leaseId);
    create.resume();
    expect(await opening).toContain("stopping or closed");
    await releasing;
    expect(await readFile(state.argvLog, "utf8")).not.toMatch(/\nstart\n/);
  } finally {
    create.resume();
    await cleanup(state.root);
  }
});

// Kills: a create that starts its unit while a reap of the lease is queued behind it.
test("a lease reaped during its create is not also started by the create", async () => {
  const create = holdVerb("create");
  const state = await harness({ internals: { run: create.run } });
  try {
    const opening = rejectionReason(open(state));
    await create.entered;
    const reaping = state.backend.reap(leaseId);
    create.resume();
    expect(await opening).toContain("stopping or closed");
    await reaping;
    // The reap restarts the unit once at most; the create must not start it as well.
    const starts = (await readFile(state.argvLog, "utf8")).match(/\nstart\n/g) ?? [];
    expect(starts.length).toBeLessThanOrEqual(1);
  } finally {
    create.resume();
    await cleanup(state.root);
  }
});

// Kills: an old start's failure releasing the lease that replaced it.
test("a start that fails after the lease was replaced leaves the replacement open", async () => {
  const start = holdVerb("start", { code: 125 });
  const state = await harness({ internals: { run: start.run } });
  try {
    const opening = rejectionReason(open(state));
    await start.entered;
    await state.backend.releaseUnit(leaseId);
    const replacement = await open(state);
    start.resume();
    expect(await opening).toContain("Podman start isolation unit failed with exit code 125");
    expect(await exitCode(replacement, "replacement")).toBe(0);
  } finally {
    start.resume();
    await cleanup(state.root);
  }
});

// Kills: an old handle's cleanup releasing the lease that replaced it.
test("an old handle's cleanup leaves the replacement lease open", async () => {
  const state = await harness();
  try {
    const first = await open(state);
    await state.backend.releaseUnit(leaseId);
    const replacement = await open(state);
    await first.cleanup();
    expect(await exitCode(replacement, "replacement")).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});
