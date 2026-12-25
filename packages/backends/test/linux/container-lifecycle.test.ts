import type { Resources, SandboxKind } from "@cell/contract";

import { expect, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  ContainerLifecycle,
  LeaseTeardown,
  SCRATCH_CHECK_NAME,
} from "#linux-backend";
import { InvocationBoundary } from "#linux-invocation-boundary";
import type { InvocationState } from "#linux-invocation-state";
import { WorkspaceBatchGate } from "#linux-workspace-applier";

import { eagerOnlyMarks } from "./eager-only-marks.js";
import { image, limits, rejectionReason } from "./harness.js";

const encoder = new TextEncoder();
const leaseId = "lifecycle-lease";
const unit = "cell-lifecycle-lease";
const workspace = "/state/workspaces/lifecycle-lease";
const capped: Resources = { ...limits, diskGiB: 0.001, inodes: 4096 };

type Placement = NonNullable<InvocationState["placement"]>;

/** The scratch check output of a correctly mounted 0.001 GiB, 4096-inode unit. */
function scratchOutput(tmpType = "tmpfs"): string {
  return [
    "1 0 0:1 / / ro,nosuid,nodev - overlay overlay rw",
    `2 1 0:2 / /tmp rw,nosuid,nodev,noexec,relatime - ${tmpType} tmpfs rw`,
    "3 1 0:3 / /home/sandbox rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw",
    "cell-scratch-section",
    "Filesystem 1B-blocks Used Available Use% Mounted on",
    "tmpfs 589824 0 589824 0% /tmp",
    "tmpfs 589824 0 589824 0% /home/sandbox",
    "cell-scratch-section",
    "Filesystem Inodes IUsed IFree IUse% Mounted on",
    "tmpfs 2048 1 2047 1% /tmp",
    "tmpfs 2048 1 2047 1% /home/sandbox",
    "cell-scratch-section",
    "/tmp 1777 1000 1000",
    "/home/sandbox 700 1000 1000",
    "",
  ].join("\n");
}

const paused: Partial<CommandResult> = {
  code: 255,
  stderr: encoder.encode("Error: container state improper"),
};

/** Records the boundary calls a lifecycle makes in the shared event log. */
class RecordingBoundary extends InvocationBoundary {
  stopOutcome: () => Promise<void> = () => Promise.resolve();
  fenceOutcome: () => Promise<void> = () => Promise.resolve();
  private readonly log: string[];

  constructor(log: string[]) {
    super({ base: (argv) => ({ argv, env: {} }), run: () => Promise.reject(new Error("no run")) });
    this.log = log;
  }

  override invalidate(container: string): void {
    this.log.push(`invalidate ${container}`);
  }

  override async fence(): Promise<void> {
    this.log.push("fence");
    await this.fenceOutcome();
  }

  override clearAfterReap(): Promise<void> {
    this.log.push("clear");
    return Promise.resolve();
  }

  override async stop(): Promise<void> {
    this.log.push("targeted stop");
    await this.stopOutcome();
  }
}

interface Fixture {
  readonly lifecycle: ContainerLifecycle;
  readonly boundary: RecordingBoundary;
  /** Podman verbs and boundary calls in the order the lifecycle made them. */
  readonly log: string[];
  readonly invocations: Map<string, Map<string, InvocationState>>;
  readonly kinds: Map<string, SandboxKind>;
  readonly suspended: Set<string>;
  readonly retired: Set<string>;
  answer: (argv: readonly string[]) => Partial<CommandResult>;
  hold: (argv: readonly string[]) => Promise<void>;
  cancelBatch: () => Promise<void>;
}

function verb(argv: readonly string[]): string {
  if (argv.at(-1) === SCRATCH_CHECK_NAME) return "scratch";
  return argv[0] === "volume" ? `volume ${argv[1] ?? ""}` : (argv[0] ?? "");
}

function fixture(): Fixture {
  const log: string[] = [];
  const state: Omit<Fixture, "lifecycle"> = {
    boundary: new RecordingBoundary(log),
    log,
    invocations: new Map(),
    kinds: new Map(),
    suspended: new Set(),
    retired: new Set(),
    answer: (argv) => (verb(argv) === "scratch" ? { stdout: encoder.encode(scratchOutput()) } : {}),
    hold: () => Promise.resolve(),
    cancelBatch: () => Promise.resolve(),
  };
  const lifecycle = new ContainerLifecycle({
    base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
    run: async (request): Promise<CommandResult> => {
      log.push(verb(request.argv));
      await state.hold(request.argv);
      return {
        code: 0,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        timedOut: false,
        outputLimitReached: false,
        streamsClosedByBound: false,
        cpuS: 0,
        peakRssKiB: 0,
        ...state.answer(request.argv),
      };
    },
    invocationBoundary: state.boundary,
    dependencyRoot: "/state/dependencies",
    cgroupParentSlice: undefined,
    kinds: state.kinds,
    invocations: state.invocations,
    suspended: state.suspended,
    managedViews: new Map(),
    retiredLeases: state.retired,
    teardown: new LeaseTeardown(),
    workspaceGate: new WorkspaceBatchGate(),
    cancelWorkspaceBatch: (): Promise<void> => state.cancelBatch(),
    uncreatedLeases: eagerOnlyMarks,
  });
  return Object.assign(state, { lifecycle });
}

async function create(f: Fixture, kind: SandboxKind = "terminal"): Promise<symbol> {
  return await f.lifecycle.create({ leaseId, kind, limits: capped, image }, workspace);
}

async function started(f: Fixture, kind: SandboxKind = "terminal"): Promise<symbol> {
  const generation = await create(f, kind);
  await f.lifecycle.start(leaseId);
  await f.lifecycle.assertScratchProven(leaseId);
  return generation;
}

/** Holds the first command `matches` accepts until `resume` is called. */
function holdFirst(
  f: Fixture,
  matches: (argv: readonly string[]) => boolean,
): { entered: Promise<undefined>; resume: () => void } {
  const entered = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  let held = false;
  f.hold = async (argv): Promise<void> => {
    if (held || !matches(argv)) return;
    held = true;
    entered.resolve(undefined);
    await gate.promise;
  };
  return {
    entered: entered.promise,
    resume: (): void => {
      gate.resolve(undefined);
    },
  };
}

function invocation(f: Fixture, overrides: Partial<InvocationState> = {}): InvocationState {
  const entry: InvocationState = {
    generation: Symbol("unregistered"),
    kind: f.kinds.get(leaseId) ?? "terminal",
    wasLaunched: false,
    state: "pending",
    ...overrides,
  };
  return entry;
}

function register(f: Fixture, execId: string, entry: InvocationState): InvocationState {
  const entries = f.invocations.get(leaseId) ?? new Map<string, InvocationState>();
  entries.set(execId, entry);
  f.invocations.set(leaseId, entries);
  return entry;
}

function placement(): Placement {
  return { leafName: "leaf", cancellation: new AbortController(), verified: true };
}

/** A release that fails before it removes anything leaves the lease closing but not retired. */
async function failedRelease(f: Fixture): Promise<void> {
  f.cancelBatch = (): Promise<void> => Promise.reject(new Error("batch cancel failed"));
  expect(await rejectionReason(f.lifecycle.release(leaseId))).toContain("batch cancel failed");
  expect(f.retired.size).toBe(0);
}

// Kills: creating over a lease whose release failed and left it closing, opening an execution or
// a dependency prepare in it, or reporting it as a plain name conflict.
test("a lease left closing by a failed release refuses create, executions and prepare", async () => {
  const f = fixture();
  await started(f);
  await failedRelease(f);
  expect(() => {
    f.lifecycle.assertCanCreate(leaseId);
  }).toThrow("isolation lease is stopping or closed");
  expect(() => f.lifecycle.assertExecutionOpen(leaseId)).toThrow("stopping or closed");
  expect(() => {
    f.lifecycle.assertDependencyLease(leaseId);
  }).toThrow("isolation lease is closed");
});

// Kills: creating a lease while its teardown runs, reported as a plain name conflict.
test("a lease being reaped refuses create as stopping", async () => {
  const f = fixture();
  await started(f);
  const stop = holdFirst(f, (argv) => argv[0] === "stop");
  const reaping = f.lifecycle.reap(leaseId);
  await stop.entered;
  expect(() => {
    f.lifecycle.assertCanCreate(leaseId);
  }).toThrow("isolation lease is stopping or closed");
  stop.resume();
  await reaping;
});

// Kills: a create that skips its own conflict checks and replaces a live unit.
test("a second create of a live lease runs no Podman command", async () => {
  const f = fixture();
  await create(f);
  const before = f.log.length;
  expect(await rejectionReason(create(f))).toContain("isolation unit name conflict");
  expect(f.log).toHaveLength(before);
});

// Kills: returning the generation of a create that a release took over.
test("a create released while it runs fails", async () => {
  const f = fixture();
  const podmanCreate = holdFirst(f, (argv) => argv[0] === "create");
  const creating = rejectionReason(create(f));
  await podmanCreate.entered;
  const releasing = f.lifecycle.release(leaseId);
  podmanCreate.resume();
  expect(await creating).toContain("isolation lease is stopping or closed");
  await releasing;
});

// Kills: recording the generation before the unit exists, so a failed create blocks the retry.
test("a failed create can be retried", async () => {
  const f = fixture();
  f.answer = (argv): Partial<CommandResult> => (argv[0] === "create" ? { code: 125 } : {});
  expect(await rejectionReason(create(f))).toContain("Podman create isolation unit failed");
  f.answer = (): Partial<CommandResult> => ({});
  expect(typeof (await create(f))).toBe("symbol");
});

// Kills: replacing the dependencies of a unit that is not suspended for a prepare.
test("dependency replacement refuses a running unit", async () => {
  const f = fixture();
  await started(f);
  const before = f.log.length;
  const replacing = f.lifecycle.replaceDependencies(
    { leaseId, kind: "terminal", limits: capped, image },
    workspace,
    undefined,
  );
  expect(await rejectionReason(replacing)).toContain("not suspended for dependency prepare");
  expect(f.log).toHaveLength(before);
});

// Kills: keeping a placement lookup from before the start, or proving the scratch mounts of a
// unit a release replaced during its start.
test("a start drops the old placement lookup and proves only its own unit", async () => {
  const f = fixture();
  await create(f);
  const start = holdFirst(f, (argv) => argv[0] === "start");
  const starting = rejectionReason(f.lifecycle.start(leaseId));
  await start.entered;
  expect(f.log.at(-2)).toBe(`invalidate ${unit}`);
  await f.lifecycle.release(leaseId);
  start.resume();
  expect(await starting).toContain("isolation lease is stopping or closed");
  expect(f.log).not.toContain("scratch");
});

// Kills: a scratch check of a released lease that keeps retrying a paused unit.
test("a released lease's scratch check stops retrying", async () => {
  const f = fixture();
  f.answer = (argv): Partial<CommandResult> => (verb(argv) === "scratch" ? paused : {});
  await create(f);
  await f.lifecycle.start(leaseId);
  await Bun.sleep(120);
  await f.lifecycle.release(leaseId);
  const checks = f.log.filter((entry) => entry === "scratch").length;
  await Bun.sleep(300);
  expect(f.log.filter((entry) => entry === "scratch")).toHaveLength(checks);
});

// Kills: a scratch check that keeps retrying a paused unit after a reap restarted the unit and
// began the restarted unit's own check, which no removal supersedes.
test("a reap's restart stops the earlier scratch check from retrying", async () => {
  const f = fixture();
  f.answer = (argv): Partial<CommandResult> => (verb(argv) === "scratch" ? paused : {});
  await create(f);
  await f.lifecycle.start(leaseId);
  await Bun.sleep(120);
  const gate = Promise.withResolvers<undefined>();
  let restarted = false;
  f.hold = async (argv): Promise<void> => {
    if (verb(argv) === "start") restarted = true;
    else if (restarted && verb(argv) === "scratch") await gate.promise;
  };
  await f.lifecycle.reap(leaseId);
  const restart = f.log.lastIndexOf("start");
  await Bun.sleep(200);
  expect(f.log.slice(restart)).toEqual(["start", "scratch"]);
  f.answer = (argv): Partial<CommandResult> =>
    verb(argv) === "scratch" ? { stdout: encoder.encode(scratchOutput()) } : {};
  gate.resolve(undefined);
  await f.lifecycle.assertScratchProven(leaseId);
});

// Kills: waiting on the scratch proof of the lease that replaced the one being waited for.
test("a wait for a released lease's scratch proof ignores its replacement's", async () => {
  const f = fixture();
  await create(f);
  const scratch = holdFirst(f, (argv) => verb(argv) === "scratch");
  await f.lifecycle.start(leaseId);
  await scratch.entered;
  const waiting = f.lifecycle.assertScratchProven(leaseId);
  await f.lifecycle.release(leaseId);
  f.answer = (argv): Partial<CommandResult> =>
    verb(argv) === "scratch" ? { stdout: encoder.encode(scratchOutput("ext4")) } : {};
  await create(f);
  await f.lifecycle.start(leaseId);
  await Bun.sleep(50);
  scratch.resume();
  expect(await rejectionReason(waiting)).toBe("resolved");
  expect(f.retired.size).toBe(0);
});

// Kills: opening an execution for a lease that has a kind but no live generation.
test("an execution needs a live unit generation", () => {
  const f = fixture();
  f.kinds.set(leaseId, "terminal");
  expect(() => f.lifecycle.assertExecutionOpen(leaseId)).toThrow("stopping or closed");
});

// Kills: a release that does not fence invocations or clear their leaves around the removal.
test("a release fences invocations before the removal and clears their leaves after it", async () => {
  const f = fixture();
  await started(f);
  const before = f.log.length;
  await f.lifecycle.release(leaseId);
  expect(f.log.slice(before)).toEqual([
    `invalidate ${unit}`,
    "fence",
    "rm",
    "volume remove",
    "clear",
  ]);
});

// Kills: a dependency detach that keeps pending invocations, placements or exec clients, does not
// fence or clear them, or keeps the old scratch proof.
test("a dependency detach cancels invocations and forgets the old scratch proof", async () => {
  const f = fixture();
  f.answer = (argv): Partial<CommandResult> =>
    verb(argv) === "scratch" ? { stdout: encoder.encode(scratchOutput("ext4")) } : {};
  await create(f);
  await f.lifecycle.start(leaseId);
  const pending = register(f, "pending", invocation(f));
  const client = new AbortController();
  const running = register(f, "running", {
    ...invocation(f, { wasLaunched: true, state: "launched", placement: placement() }),
    client,
  });
  const before = f.log.length;
  await f.lifecycle.detachDependencies(leaseId);
  expect(f.log.slice(before)).toEqual([
    `invalidate ${unit}`,
    "fence",
    "rm",
    "volume remove",
    "clear",
  ]);
  expect(pending.state).toBe("cancelled");
  expect(running.placement?.cancellation.signal.aborted).toBe(true);
  expect(client.signal.aborted).toBe(true);
  expect([...(f.invocations.get(leaseId)?.keys() ?? [])]).toEqual(["running"]);
  expect(f.invocations.get(leaseId)?.get("running")).toMatchObject({ cleaned: true });
  expect(await rejectionReason(f.lifecycle.assertScratchProven(leaseId))).toBe("resolved");
  expect(f.retired.size).toBe(0);
});

// Kills: restarting a whole-unit lease while an exec client is still running, or without aborting
// the client first, which lets it start its workload in the restarted unit.
test.each(["check", "build"] as const)(
  "a %s unit restarts only after its aborted exec client has exited",
  async (kind) => {
    const f = fixture();
    await started(f, kind);
    const client = new AbortController();
    const exit = Promise.withResolvers<number>();
    register(f, "exec", {
      ...invocation(f, { wasLaunched: true, state: "launched" }),
      client,
      clientExit: exit.promise,
    });
    const before = f.log.length;
    const reaping = f.lifecycle.reap(leaseId);
    await Bun.sleep(100);
    expect(client.signal.aborted).toBe(true);
    expect(f.log.slice(before)).toEqual([`invalidate ${unit}`, "fence", "stop"]);
    expect(f.invocations.get(leaseId)?.get("exec")?.cleaned).toBeUndefined();
    exit.resolve(143);
    await reaping;
    expect(f.log.slice(before + 3)).toEqual(["clear", "start", "scratch"]);
    expect(f.invocations.get(leaseId)?.get("exec")?.cleaned).toBe(true);
  },
);

// Kills: reporting a check or build workload as stopped, or restarting its unit, while an exec
// client cannot be shown to have exited.
test.each(["check", "build"] as const)(
  "a %s lease whose exec client does not exit is retired with its unit stopped",
  async (kind) => {
    const f = fixture();
    await started(f, kind);
    const entry = register(f, "exec", {
      ...invocation(f, { wasLaunched: true, state: "launched" }),
      clientExit: new Promise<number>(() => undefined),
    });
    const before = f.log.length;
    const reaping = f.lifecycle.provenCleanup(leaseId, () => f.lifecycle.reap(leaseId));
    expect(await rejectionReason(reaping)).toContain(
      "slot must be retired: command cleanup could not be proven: invocation clients did not exit",
    );
    expect(f.log.slice(before)).toEqual([`invalidate ${unit}`, "fence", "stop"]);
    expect(f.invocations.get(leaseId)?.get("exec")).toBe(entry);
    expect(entry.cleaned).toBeUndefined();
    expect(f.retired).toEqual(new Set([leaseId]));
  },
  10_000,
);

// Kills: recreating a unit for a dependency change while an exec client of the removed one is still
// running, which lets it start its workload in the replacement, or leaving that lease in service.
test("a dependency detach waits for the removed unit's exec clients", async () => {
  const f = fixture();
  await started(f, "check");
  const exit = Promise.withResolvers<number>();
  const running: InvocationState = {
    ...invocation(f, { wasLaunched: true, state: "launched" }),
    clientExit: exit.promise,
  };
  register(f, "exec", running);
  const before = f.log.length;
  let detached = false;
  const detaching = f.lifecycle.detachDependencies(leaseId).then(() => {
    detached = true;
  });
  await Bun.sleep(100);
  expect(detached).toBe(false);
  expect(f.log.slice(before)).not.toContain("clear");
  exit.resolve(143);
  await detaching;
  expect(f.log.at(-1)).toBe("clear");
  expect(f.retired.size).toBe(0);
});

// Kills: treating a detach as proven while an exec client cannot be shown to have exited.
test("a dependency detach whose exec client does not exit retires the lease", async () => {
  const f = fixture();
  await started(f, "check");
  register(f, "exec", {
    ...invocation(f, { wasLaunched: true, state: "launched" }),
    clientExit: new Promise<number>(() => undefined),
  });
  expect(await rejectionReason(f.lifecycle.detachDependencies(leaseId))).toContain(
    "slot must be retired: command cleanup could not be proven: invocation clients did not exit",
  );
  expect(f.retired).toEqual(new Set([leaseId]));
}, 10_000);

// Kills: giving up a release before the container removal when a placement write has not settled,
// reporting that release as proven, or forgetting the lease so a second release cannot finish it.
test.each(["terminal", "scratch"] as const)(
  "a %s release removes the container although placement writes have not settled",
  async (kind) => {
    const f = fixture();
    await started(f, kind);
    f.boundary.fenceOutcome = (): Promise<void> =>
      Promise.reject(new Error("invocation placement did not settle"));
    const before = f.log.length;
    expect(await rejectionReason(f.lifecycle.release(leaseId))).toContain(
      "slot must be retired: command cleanup could not be proven: invocation placement did not",
    );
    expect(f.log.slice(before)).toEqual([`invalidate ${unit}`, "fence", "rm", "volume remove"]);
    expect(f.retired).toEqual(new Set([leaseId]));
    expect(f.lifecycle.currentGeneration(leaseId)).toBeDefined();
    f.boundary.fenceOutcome = (): Promise<void> => Promise.resolve();
    expect(await rejectionReason(f.lifecycle.release(leaseId))).toBe("resolved");
    expect(f.log.at(-1)).toBe("clear");
    expect(f.lifecycle.currentGeneration(leaseId)).toBeUndefined();
  },
);

// Kills: a reap for a caller that no longer owns the lease, or one that does not cancel pending
// invocations, fence them, wait for exec clients or clear leaves between stop and start.
test("a reap cancels, fences, waits for clients and clears leaves between stop and start", async () => {
  const f = fixture();
  await started(f);
  const pending = register(f, "pending", invocation(f));
  const before = f.log.length;
  await f.lifecycle.reap(leaseId, () => false);
  expect(f.log).toHaveLength(before);
  expect(pending.state).toBe("pending");
  const exit = Promise.withResolvers<number>();
  register(f, "running", {
    ...invocation(f, { wasLaunched: true, state: "launched" }),
    clientExit: exit.promise,
  });
  const reaping = f.lifecycle.reap(leaseId);
  await Bun.sleep(100);
  expect(f.log.slice(before)).toEqual([`invalidate ${unit}`, "fence", "stop"]);
  exit.resolve(0);
  await reaping;
  expect(f.log.slice(before)).toEqual([
    `invalidate ${unit}`,
    "fence",
    "stop",
    "clear",
    "start",
    "scratch",
  ]);
  expect(pending.state).toBe("cancelled");
});

// Kills: a targeted stop that leaves a pending invocation registered or its placement running.
test("stopping a pending invocation cancels it and its placement", async () => {
  const f = fixture();
  await started(f);
  const pending = register(f, "pending", invocation(f, { placement: placement() }));
  expect(await f.lifecycle.stopInvocation(leaseId, "pending")).toBe("proven");
  expect(pending.state).toBe("cancelled");
  expect(pending.placement?.cancellation.signal.aborted).toBe(true);
  expect(f.log).not.toContain("targeted stop");
});

// Kills: stopping an invocation twice, or never recording a proven targeted stop.
test("a proven targeted stop is recorded and not repeated", async () => {
  const f = fixture();
  await started(f);
  const placed = register(
    f,
    "placed",
    invocation(f, { wasLaunched: true, state: "exited", placement: placement() }),
  );
  const before = f.log.length;
  expect(await f.lifecycle.stopInvocation(leaseId, "placed")).toBe("proven");
  expect(await f.lifecycle.stopInvocation(leaseId, "placed")).toBe("proven");
  expect(placed.cleaned).toBe(true);
  expect(f.log.slice(before)).toEqual(["targeted stop"]);
});

// Kills: trying a targeted stop without a placement, or accepting or counting a failed one as
// proven instead of recovering the unit with a restart.
test.each([
  ["without a placement", false, undefined],
  ["whose targeted stop fails", true, "unproven"],
] as const)("an invocation %s is recovered by a restart", async (_label, placed, failure) => {
  const f = fixture();
  await started(f);
  f.boundary.stopOutcome = (): Promise<void> =>
    failure === undefined ? Promise.resolve() : Promise.reject(new Error(failure));
  register(
    f,
    "exec",
    invocation(f, {
      wasLaunched: true,
      state: "exited",
      ...(placed ? { placement: placement() } : {}),
    }),
  );
  const before = f.log.length;
  expect(await f.lifecycle.stopInvocation(leaseId, "exec")).toBe("proven");
  expect(f.log.slice(before)).toEqual([
    ...(placed ? ["targeted stop"] : []),
    `invalidate ${unit}`,
    "fence",
    "stop",
    "clear",
    "start",
    "scratch",
  ]);
});

// Kills: finishing an invocation recovery before the restarted unit's scratch proof, or a
// recovery that leaves other pending invocations registered.
test("a recovery cancels pending invocations and waits for the scratch proof", async () => {
  const f = fixture();
  await started(f);
  const pending = register(f, "pending", invocation(f));
  register(f, "unplaced", invocation(f, { wasLaunched: true, state: "exited" }));
  f.answer = (argv): Partial<CommandResult> =>
    verb(argv) === "scratch" ? { stdout: encoder.encode(scratchOutput("ext4")) } : {};
  expect(await rejectionReason(f.lifecycle.stopInvocation(leaseId, "unplaced"))).toContain(
    "slot must be retired",
  );
  expect(pending.state).toBe("cancelled");
  expect(f.retired).toEqual(new Set([leaseId]));
});

// Kills: stopping an invocation that never launched, or restarting a suspended unit to stop one.
test("a stop leaves a never-launched invocation and a suspended unit alone", async () => {
  const f = fixture();
  await started(f);
  register(f, "cancelled", invocation(f, { state: "cancelled" }));
  register(f, "launched", invocation(f, { wasLaunched: true, state: "exited" }));
  const before = f.log.length;
  expect(await f.lifecycle.stopInvocation(leaseId, "cancelled")).toBe("proven");
  f.suspended.add(leaseId);
  expect(await f.lifecycle.stopInvocation(leaseId, "launched")).toBe("proven");
  expect(f.log).toHaveLength(before);
});

// Kills: a queued stop that acts on a lease a reap compacted, or inside a lease retired meanwhile.
test("a queued stop checks the lease again when its turn comes", async () => {
  const f = fixture();
  await started(f);
  register(
    f,
    "placed",
    invocation(f, { wasLaunched: true, state: "exited", placement: placement() }),
  );
  const stop = holdFirst(f, (argv) => argv[0] === "stop");
  const reaping = f.lifecycle.reap(leaseId);
  await stop.entered;
  const stopping = f.lifecycle.stopInvocation(leaseId, "placed");
  stop.resume();
  await reaping;
  expect(await stopping).toBe("proven");
  expect(f.log).not.toContain("targeted stop");
  register(
    f,
    "slow",
    invocation(f, { wasLaunched: true, state: "exited", placement: placement() }),
  );
  register(f, "next", invocation(f, { wasLaunched: true, state: "exited" }));
  const targeted = Promise.withResolvers<undefined>();
  f.boundary.stopOutcome = (): Promise<void> => targeted.promise;
  const slow = f.lifecycle.stopInvocation(leaseId, "slow");
  await Bun.sleep(20);
  const retiredStop = rejectionReason(f.lifecycle.stopInvocation(leaseId, "next"));
  f.lifecycle.retireExecutionLease(leaseId);
  targeted.resolve(undefined);
  const mark = f.log.length;
  expect(await slow).toBe("proven");
  expect(await retiredStop).toBe("Error: slot must be retired: lease cleanup could not be proven");
  expect(f.log.slice(mark)).toEqual([]);
});

// Kills: retiring the lease that replaced the one whose cleanup failed, never retiring a lease
// whose execution cleanup failed, or serving a retired lease.
test("only the lease whose cleanup failed is retired, and a retired lease is refused", async () => {
  const f = fixture();
  await started(f);
  const replaced = f.lifecycle.provenCleanup(leaseId, async () => {
    await f.lifecycle.release(leaseId);
    await create(f);
    throw new Error("old cleanup failed");
  });
  expect(await rejectionReason(replaced)).toContain("old cleanup failed");
  expect(f.retired.size).toBe(0);
  f.lifecycle.retireExecutionLease(leaseId);
  expect(f.lifecycle.isRetired(leaseId)).toBe(true);
  expect(() => f.lifecycle.assertExecutionOpen(leaseId)).toThrow("slot must be retired");
});
