import type { ManifestEntry } from "@cell/contract";
import type {
  BackendProbe,
  InspectedEntry,
  IsolationBackend,
  IsolationLeaseOptions,
  IsolationUnit,
  LeaseRuntimeOptions,
  LeaseState,
  WorkspaceApplier,
  WorkspacePublisher,
} from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeBackend } from "../exec/fakes.js";

const limits = { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 };
const file: ManifestEntry = {
  path: "retained",
  type: "file",
  size: 0,
  mode: 0o600,
  mtime: 0,
  sha256: "0".repeat(64),
};
const input = {
  args: {
    execId: "sample",
    argv: ["tool"] as [string],
    cwd: ".",
    env: {},
    stdin: null,
    timeoutS: 5,
    outputMaxBytes: 100,
  },
  stdout: (): void => undefined,
  stderr: (): void => undefined,
};

interface Fixture {
  runtime: LeaseRuntime;
  options: LeaseRuntimeOptions;
  controls: {
    create(options: IsolationLeaseOptions): Promise<void>;
    cleanup(): Promise<void>;
    install(signal?: AbortSignal): Promise<void>;
    inspect(): Promise<readonly InspectedEntry[]>;
  };
  events: { creates: number; cleanups: number; commits: number; retired: string[] };
  unit: FakeBackend["unit"];
  state: LeaseState;
}

function fixture(
  root = "/workspace",
  applier = true,
  overrides: Partial<LeaseRuntimeOptions> = {},
): Fixture {
  const fake = new FakeBackend();
  const { unit } = fake;
  const state: LeaseState = { state: "active", expiresAt: 10_000 };
  const events = { creates: 0, cleanups: 0, commits: 0, retired: [] as string[] };
  const controls = {
    create: (_options: IsolationLeaseOptions): Promise<void> => Promise.resolve(),
    cleanup: (): Promise<void> => Promise.resolve(),
    install: (_signal?: AbortSignal): Promise<void> => Promise.resolve(),
    inspect: (): Promise<readonly InspectedEntry[]> => Promise.resolve([]),
  };
  const workspaceApplier: WorkspaceApplier = {
    inspect: () => controls.inspect(),
    removeEntries: () => Promise.resolve(),
    installEntries: (_entries, signal) => controls.install(signal),
  };
  const backend = {
    flavour: fake.flavour,
    probe: (): Promise<BackendProbe> => fake.probe(),
    async createLease(options): Promise<IsolationUnit> {
      events.creates += 1;
      await controls.create(options);
      return {
        spawn: unit.spawn.bind(unit),
        kill: unit.kill.bind(unit),
        async cleanup(): Promise<void> {
          events.cleanups += 1;
          await controls.cleanup();
        },
        ...(applier ? { workspaceApplier } : {}),
      };
    },
  } satisfies IsolationBackend;
  let plans = 0;
  const options: LeaseRuntimeOptions = {
    backend,
    leaseId: "lease",
    kind: "check",
    limits,
    workspaceRoot: root,
    workspace: { origin: "fresh" },
    now: () => 0,
    leaseState: () => state,
    nextId: () => (++plans === 1 ? "plan" : `plan-${String(plans)}`),
    publish: (_manifest, _lease, leaseState, signal) =>
      Promise.resolve({
        commit: (): boolean => {
          if (signal.aborted || leaseState().state !== "active") return false;
          events.commits += 1;
          return true;
        },
      }),
    image: "sample-image",
    allowedEnv: new Set<string>(),
    isCredentialValue: () => false,
    onRetire: (reason: string) => {
      events.retired.push(reason);
    },
    ...overrides,
  };
  return { runtime: new LeaseRuntime(options), options, controls, events, unit, state };
}

function unavailable(value: unknown): void {
  expect(value).toMatchObject({ ok: false, error: { code: "unavailable" } });
}

async function ready(runtime: LeaseRuntime): Promise<void> {
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(await runtime.syncPlan([])).toEqual({
    ok: true,
    reply: { planId: "plan", need: [], remove: [] },
  });
  expect(await runtime.syncApply({ planId: "plan", bytes: 1024, entries: [] })).toEqual({
    ok: true,
    reply: { applied: 0, bytes: 1024 },
  });
  expect(runtime.isReady()).toBe(true);
}

// Kills: marking acquisition ready, skipping the backend lease options, or spawning before sync.
test("start acquires once and refuses unready exec before spawn", async () => {
  const { runtime, controls, unit, events } = fixture();
  unavailable(await runtime.exec(input));
  controls.create = (options): Promise<void> => {
    expect(options).toEqual({
      kind: "check",
      leaseId: "lease",
      image: "sample-image",
      workspaceRoot: "/workspace",
      limits,
    });
    return Promise.resolve();
  };
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(events.creates).toBe(1);
  expect(runtime.isReady()).toBe(false);
  const denied = runtime.exec(input);
  await Bun.sleep(0);
  expect(unit.spawns).toEqual([]);
  unavailable(await denied);
  await runtime.terminate("released");
});

// Kills: a runtime with no workspace sync yet reporting a plan id as applicable.
test("a runtime has no sync plan before start and then only the one it issued", async () => {
  const { runtime } = fixture();
  expect(runtime.hasSyncPlan("plan")).toBe(false);
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(runtime.hasSyncPlan("plan")).toBe(false);
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true, reply: { planId: "plan" } });
  expect(runtime.hasSyncPlan("plan")).toBe(true);
  expect(runtime.hasSyncPlan("plan-2")).toBe(false);
});

// Kills: acquiring without checking createLease support or leaking a unit missing a required applier.
test("start requires backend support and a sync applier for a sync kind", async () => {
  const { runtime, options, events } = fixture(undefined, false);
  const unsupported = new LeaseRuntime({
    ...options,
    backend: {
      flavour: options.backend.flavour,
      probe: (): Promise<BackendProbe> => options.backend.probe(),
    },
  });
  expect(await unsupported.start()).toMatchObject({
    ok: false,
    error: { code: "unavailable", message: "Backend does not support createLease" },
  });
  unavailable(await runtime.start());
  expect(events.cleanups).toBe(1);
  expect(runtime.isReady()).toBe(false);
  await runtime.terminate("released");
  expect(events.cleanups).toBe(1);
});

// Kills: allowing a second operation during exec, or using the wire wrapper for runtime exec.
test("exec owns the workspace until its raw child result has settled", async () => {
  const { runtime, unit, events } = fixture();
  await ready(runtime);
  const data: Uint8Array[] = [];
  const pending = runtime.exec({
    ...input,
    stderr: (bytes) => {
      data.push(bytes);
    },
  });
  expect(runtime.isBusy()).toBe(true);
  unavailable(await runtime.syncPlan([]));
  unavailable(await runtime.syncApply({ planId: "plan", bytes: 1024, entries: [] }));
  unavailable(await runtime.exec(input));
  expect(unit.spawns).toHaveLength(1);
  unit.stderr.controller.enqueue(new TextEncoder().encode("@@SANDBOX-RC raw"));
  unit.closePipes();
  unit.exit(7);
  expect(await pending).toMatchObject({ ok: true, result: { rc: 7, timedOut: false } });
  expect(await new Blob(data.map((bytes) => Uint8Array.from(bytes))).text()).toBe(
    "@@SANDBOX-RC raw",
  );
  expect(runtime.isBusy()).toBe(false);
  expect(events.commits).toBe(1);
  await runtime.terminate("released");
});

// Kills: admitting exec during apply, mapping all sync failures to unavailable, or publishing after preemption.
test("apply reserves exclusivity, maps sync errors and aborts before publishing", async () => {
  const { runtime, controls, events, unit } = fixture();
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true });
  expect(await runtime.syncApply({ planId: "not-issued", bytes: 0, entries: [] })).toMatchObject({
    ok: false,
    error: { code: "reject" },
  });
  expect(
    await runtime.syncApply({ planId: "plan", bytes: 536_870_913, entries: [] }),
  ).toMatchObject({
    ok: false,
    error: { code: "quota" },
  });
  const installing = Promise.withResolvers<undefined>();
  controls.install = async (signal): Promise<void> => {
    await new Promise<void>((resolve) => {
      signal?.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
      installing.resolve(undefined);
    });
  };
  const apply = runtime.syncApply({ planId: "plan", bytes: 1024, entries: [] });
  await installing.promise;
  unavailable(await runtime.exec(input));
  expect(unit.spawns).toHaveLength(0);
  unavailable(await runtime.syncPlan([]));
  const cleanup = runtime.terminate("preempted");
  expect(await apply).toMatchObject({ ok: false, error: { code: "preempted", sshExit: 69 } });
  await cleanup;
  expect(events).toMatchObject({ commits: 0, cleanups: 1 });
  expect(runtime.isReady()).toBe(false);
});

// Kills: returning child RC on lease termination, cleaning the unit before whole-unit stop settles,
// deleting the retained tree, or executing cleanup twice.
test.each([
  ["released", "lease_invalid", 65],
  ["expired", "lease_invalid", 65],
  ["preempted", "preempted", 69],
] as const)(
  "terminating with %s aborts exec and retains the workspace",
  async (reason, code, sshExit) => {
    const root = await mkdtemp(join(tmpdir(), "cell-runtime-"));
    try {
      const retained = join(root, "retained");
      await writeFile(retained, "retained data");
      const { runtime, events, unit } = fixture(root);
      await ready(runtime);
      unit.stallKill = true;
      const pending = runtime.exec(input);
      await Bun.sleep(0);
      const cleanup = runtime.terminate(reason);
      expect(runtime.terminate("released")).toBe(cleanup);
      expect(runtime.isReady()).toBe(false);
      unit.closePipes();
      await Bun.sleep(0);
      expect(unit.kills).toStrictEqual([undefined]);
      expect(unit.spawns[0]?.signal.aborted).toBe(true);
      unit.exit(0);
      expect(events.cleanups).toBe(0);
      unit.killing.resolve(undefined);
      const completion = await pending;
      expect(completion).not.toHaveProperty("result");
      expect(completion).toMatchObject({
        ok: false,
        error: {
          code,
          sshExit,
          message: reason === "preempted" ? "Lease preempted" : "Invalid lease",
        },
        retireSlot: false,
        outputLimited: false,
      });
      await cleanup;
      await runtime.terminate(reason);
      expect(events.cleanups).toBe(1);
      expect(await readFile(retained, "utf8")).toBe("retained data");
      expect(await runtime.exec(input)).toMatchObject({ ok: false, error: { code } });
      expect(runtime.isBusy()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

// Kills: ignoring a required-stop failure, admitting subsequent work, or notifying retirement twice.
test("kill failure retires once and later operations are unavailable", async () => {
  const { runtime, unit, controls, events } = fixture();
  await ready(runtime);
  unit.stallKill = true;
  const result = runtime.exec(input);
  await Bun.sleep(0);
  unit.closePipes();
  unit.exit(0);
  unit.killing.reject(new Error("stop failed"));
  expect(await result).toMatchObject({ ok: false, retireSlot: true });
  expect(runtime.isRetired()).toBe(true);
  expect(runtime.isReady()).toBe(false);
  unavailable(await runtime.exec(input));
  unavailable(await runtime.syncPlan([]));
  unavailable(await runtime.start());
  controls.cleanup = (): Promise<void> => Promise.reject(new Error("cleanup failed"));
  await runtime.terminate("released");
  expect(events.retired).toHaveLength(1);
  expect(events).toMatchObject({ creates: 1, cleanups: 1 });
});

// Kills: creation-cleanup-unproven, treating failed creation with uncertain isolation cleanup as retryable.
test("a backend createLease retirement sentinel retires without exposing backend details", async () => {
  const { runtime, controls, events } = fixture();
  controls.create = (): Promise<void> =>
    Promise.reject(new Error("slot must be retired: backend diagnostic"));
  expect(runtime.isCleanupUnproven()).toBe(false);
  unavailable(await runtime.start());
  expect(runtime.isRetired()).toBe(true);
  expect(runtime.isCleanupUnproven()).toBe(true);
  unavailable(await runtime.start());
  unavailable(await runtime.exec(input));
  expect(events.retired).toHaveLength(1);
  expect(events).toMatchObject({ creates: 1 });
  await runtime.terminate("released");
  expect(runtime.isCleanupUnproven()).toBe(true);
});

// Kills: dropping the cleanup-unproven flag on cleanup rejection, or skipping a late-acquired unit's cleanup.
test("termination waits for in-flight creation and retires on cleanup failure", async () => {
  const { runtime, controls, events } = fixture();
  const creating = Promise.withResolvers<undefined>();
  controls.create = (): Promise<void> => creating.promise;
  controls.cleanup = (): Promise<void> => Promise.reject(new Error("cleanup failed"));
  const start = runtime.start();
  await Bun.sleep(0);
  expect(events.creates).toBe(1);
  const stop = runtime.terminate("preempted");
  expect(runtime.isCleanupUnproven()).toBe(false);
  creating.resolve(undefined);
  expect(await start).toMatchObject({ ok: false, error: { code: "preempted" } });
  await stop;
  expect(runtime.isRetired()).toBe(true);
  expect(runtime.isCleanupUnproven()).toBe(true);
  expect(events.retired).toHaveLength(1);
  // Creation's own cleanup failed, so the termination that waited for it made another attempt.
  expect(events).toMatchObject({ cleanups: 2 });
});

// Kills: consulting only local readiness and failing to recheck the injected live lease.
test("an externally expired lease refuses exec even before local termination is invoked", async () => {
  const { runtime, state, unit } = fixture();
  await ready(runtime);
  state.expiresAt = 0;
  expect(await runtime.exec(input)).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
  expect(unit.spawns).toHaveLength(0);
  await runtime.terminate("expired");
});

// Kills: treating an uninspected retained workspace as empty and leaving stale denied files in it.
test("first plan uses inspected workspace entries, including stale denied files", async () => {
  const { runtime, controls } = fixture(undefined, true, {
    workspace: { origin: "restored", manifest: [], ready: false },
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  let inspections = 0;
  controls.inspect = (): Promise<readonly InspectedEntry[]> => {
    inspections += 1;
    return Promise.resolve(
      [
        { ...file, mtimeNs: 0n },
        { ...file, mtimeNs: 0n },
      ].map(({ mtime: _mtime, ...entry }) => entry),
    );
  };
  expect(await runtime.syncPlan([])).toMatchObject({ ok: false, error: { code: "reject" } });
  expect(inspections).toBe(1);
  expect(await runtime.syncPlan([])).toMatchObject({ ok: false, error: { code: "reject" } });
  controls.inspect = (): Promise<readonly InspectedEntry[]> =>
    Promise.resolve([
      { path: ".env", type: "file", size: 0, mtimeNs: 0n, mode: 0o600, sha256: "0".repeat(64) },
    ]);
  expect(await runtime.syncPlan([])).toEqual({
    ok: true,
    reply: { planId: "plan", need: [], remove: [".env"] },
  });
  await runtime.terminate("released");
});

// Kills: invalidating a fresh snapshot before the first plan.
test("fresh workspaces plan against an empty tree without inspection", async () => {
  const marked: string[] = [];
  const { runtime } = fixture(undefined, true, {
    beforeMutation: (lease) => marked.push(lease),
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(runtime.isReady()).toBe(false);
  expect(await runtime.syncPlan([file])).toEqual({
    ok: true,
    reply: { planId: "plan", need: [file.path], remove: [] },
  });
  expect(marked).toEqual([]);
  await runtime.terminate("released");
});

// Kills: using the publisher's default marker despite an explicit hook, or dropping the fence on apply.
test("apply stages publication with the explicit workspace mutation fence", async () => {
  const ordering: string[] = [];
  const stage: WorkspacePublisher = (_manifest, lease, _state, _signal, fence) => {
    ordering.push(`stage ${lease} ${String(fence)}`);
    return Promise.resolve({ commit: () => true });
  };
  const { runtime } = fixture(undefined, true, {
    publish: Object.assign(stage, { markUnready: () => 99 }),
    beforeMutation: (lease) => {
      ordering.push(`mark ${lease}`);
      return 17;
    },
  });
  await ready(runtime);
  expect(ordering).toEqual(["mark lease", "stage lease 17"]);
  await runtime.terminate("released");
});

// Kills: discarding the restored manifest or substituting a constant readiness flag.
test.each([true, false])("uses the recovered manifest and its ready=%s flag", async (ready) => {
  const { runtime } = fixture(undefined, true, {
    workspace: { origin: "restored", manifest: [file], ready },
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(runtime.isReady()).toBe(ready);
  expect(await runtime.syncPlan([file])).toEqual({
    ok: true,
    reply: { planId: "plan", need: [], remove: [] },
  });
  await runtime.terminate("released");
});

// Kills: accepting unsupported kinds and only refusing once exec is attempted.
test.each(["agent", "service"] as const)(
  "start refuses %s without allocating a backend unit",
  async (kind) => {
    const { runtime, events } = fixture(undefined, true, { kind });
    expect(await runtime.start()).toMatchObject({
      ok: false,
      error: { code: "unavailable", message: "Lease runtime requires a workspace kind" },
    });
    expect(events.creates).toBe(0);
  },
);

// Kills: dropping the per-exec signal, choosing the wrong kill scope, or ending the lease on disconnect.
test.each([
  ["eval", ["sample"]],
  ["check", [undefined]],
  ["build", [undefined]],
] as const)("disconnects a %s exec without ending the lease", async (kind, kills) => {
  const { runtime, unit, events } = fixture(undefined, true, { kind });
  await ready(runtime);
  const disconnect = new AbortController();
  const pending = runtime.exec({ ...input, signal: disconnect.signal });
  await Bun.sleep(0);
  expect(unit.spawns).toHaveLength(1);
  disconnect.abort();
  unit.closePipes();
  unit.exit(0);
  const completion = await pending;
  unavailable(completion);
  expect(completion).not.toHaveProperty("result");
  expect(unit.kills).toEqual([...kills]);
  expect(unit.spawns[0]?.signal.aborted).toBe(true);
  expect(runtime.isRetired()).toBe(false);
  expect(events.cleanups).toBe(0);
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true, reply: { planId: "plan-2" } });
  expect(await runtime.syncApply({ planId: "plan-2", bytes: 1024, entries: [] })).toMatchObject({
    ok: true,
  });
  expect(runtime.isReady()).toBe(true);
  await runtime.terminate("released");
});

// Kills: letting an earlier disconnect mask lease termination or waiting for group kill before escalating.
test.each([
  ["preempted", "preempted"],
  ["released", "lease_invalid"],
] as const)("%s supersedes an in-flight disconnect", async (reason, code) => {
  const { runtime, unit } = fixture(undefined, true, { kind: "eval" });
  await ready(runtime);
  const disconnect = new AbortController();
  unit.stallGroupKill = true;
  const pending = runtime.exec({ ...input, signal: disconnect.signal });
  await Bun.sleep(0);
  disconnect.abort();
  unit.closePipes();
  unit.exit(0);
  await Bun.sleep(0);
  try {
    expect(unit.kills).toStrictEqual(["sample"]);
    const stop = runtime.terminate(reason);
    await Bun.sleep(0);
    expect(unit.kills).toStrictEqual(["sample", undefined]);
    unit.killingGroup.resolve(undefined);
    const completion = await pending;
    expect(completion).toMatchObject({ ok: false, error: { code }, retireSlot: false });
    expect(completion).not.toHaveProperty("result");
    await stop;
  } finally {
    unit.killingGroup.resolve(undefined);
  }
});

// Kills: keeping the old snapshot after exec, skipping durable invalidation, or marking after spawn.
test.each(["exit", "spawn failure"] as const)(
  "exec invalidates the workspace snapshot at spawn, including on %s",
  async (outcome) => {
    const marked: { lease: string; spawns: number }[] = [];
    const { runtime, unit, controls } = fixture(undefined, true, {
      workspace: { origin: "restored", ready: true, manifest: [file] },
      beforeMutation: (lease) => marked.push({ lease, spawns: unit.spawns.length }),
    });
    expect(await runtime.start()).toMatchObject({ ok: true });
    unit.stallSpawn = outcome === "spawn failure";
    const pending = runtime.exec(input);
    await Bun.sleep(0);
    expect(unit.spawns).toHaveLength(1);
    if (outcome === "spawn failure") {
      unit.spawning.reject(new Error("backend spawn failed"));
      unavailable(await pending);
    } else {
      unit.closePipes();
      unit.exit();
      expect(await pending).toMatchObject({ ok: true });
    }
    expect(marked).toEqual([{ lease: "lease", spawns: 0 }]);
    expect(runtime.isReady()).toBe(false);
    controls.inspect = (): Promise<readonly InspectedEntry[]> =>
      Promise.reject(new Error("inspection unavailable"));
    unavailable(await runtime.syncPlan([file]));
    controls.inspect = (): Promise<readonly InspectedEntry[]> =>
      Promise.resolve([
        { path: "new", type: "file", size: 0, mtimeNs: 0n, mode: file.mode, sha256: file.sha256 },
      ]);
    expect(await runtime.syncPlan([file])).toEqual({
      ok: true,
      reply: { planId: "plan", need: [file.path], remove: ["new"] },
    });
    await runtime.terminate("released");
  },
);

// Kills: invalidating even an invocation rejected before spawn, or spawning despite a failed durable mark.
test("exec only invalidates at spawn and does not start a child if the mark fails", async () => {
  const marked: string[] = [];
  const { runtime, unit } = fixture(undefined, true, {
    workspace: { origin: "restored", ready: true, manifest: [] },
    beforeMutation: (lease) => {
      marked.push(lease);
      throw new Error("workspace mark failed");
    },
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(await runtime.exec({ ...input, args: { ...input.args, timeoutS: 11 } })).toMatchObject({
    ok: false,
    error: { code: "quota" },
  });
  expect(marked).toEqual([]);
  expect(runtime.isReady()).toBe(true);
  unavailable(await runtime.exec(input));
  expect(unit.spawns).toEqual([]);
  expect(marked).toEqual(["lease"]);
  expect(runtime.isReady()).toBe(false);
  await runtime.terminate("released");
});

// Kills: returning retired-slot unavailable before the authoritative lease-state error.
test("a retired runtime reports later lease preemption", async () => {
  const { runtime, controls } = fixture();
  controls.create = (): Promise<void> => Promise.reject(new Error("slot must be retired: fake"));
  unavailable(await runtime.start());
  expect(runtime.isRetired()).toBe(true);
  await runtime.terminate("preempted");
  expect(await runtime.exec(input)).toMatchObject({ ok: false, error: { code: "preempted" } });
});

// Kills: busy-ignores-closing, by querying busy when no operation remains but cleanup is pending.
test("termination cleanup keeps a started runtime busy until cleanup settles", async () => {
  const { runtime, controls, events } = fixture();
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(runtime.isBusy()).toBe(false);
  const cleaning = Promise.withResolvers<undefined>();
  controls.cleanup = (): Promise<void> => cleaning.promise;
  const stop = runtime.terminate("released");
  await Bun.sleep(0);
  try {
    expect(events.cleanups).toBe(1);
    expect(runtime.isBusy()).toBe(true);
  } finally {
    cleaning.resolve(undefined);
  }
  await stop;
  expect(runtime.isBusy()).toBe(false);
});

// Kills: post-exec-recheck-skipped, leaking a child result if only the lease clock expires.
test("clock expiry during exec wins over a completed child result", async () => {
  let now = 0;
  const { runtime, state, unit } = fixture(undefined, true, { now: () => now });
  await ready(runtime);
  const pending = runtime.exec(input);
  await Bun.sleep(0);
  expect(unit.spawns).toHaveLength(1);
  now = state.expiresAt;
  unit.closePipes();
  unit.exit(0);
  const completion = await pending;
  expect(completion).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
  expect(completion).not.toHaveProperty("result");
  await runtime.terminate("expired");
});

// Kills: ended-drops-retireslot and ended-drops-outputlimited on the lease-error result.
test("termination preserves retirement and capped output when whole-unit kill fails", async () => {
  const { runtime, unit } = fixture();
  await ready(runtime);
  unit.stallKill = true;
  const capped = Promise.withResolvers<undefined>();
  const pending = runtime.exec({
    ...input,
    stdout: () => {
      capped.resolve(undefined);
    },
  });
  unit.stdout.controller.enqueue(new Uint8Array(input.args.outputMaxBytes));
  await capped.promise;
  const stop = runtime.terminate("preempted");
  unit.closePipes();
  unit.exit(0);
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([undefined]);
  unit.killing.reject(new Error("whole-unit kill failed"));
  const completion = await pending;
  expect(completion).toMatchObject({
    ok: false,
    error: { code: "preempted" },
    retireSlot: true,
    outputLimited: true,
  });
  expect(completion).not.toHaveProperty("result");
  await stop;
});

// Kills: syncapply-ignores-end, returning apply success after expiry at the final runtime check.
test("clock expiry after sync commit suppresses the successful apply reply", async () => {
  let committed = false;
  let postCommitReads = 0;
  const { runtime, state } = fixture(undefined, true, {
    now: () => (committed && ++postCommitReads > 1 ? state.expiresAt : 0),
    publish: () =>
      Promise.resolve({
        commit: () => {
          committed = true;
          return true;
        },
      }),
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true });
  const applied = await runtime.syncApply({ planId: "plan", bytes: 1024, entries: [] });
  expect(committed).toBe(true);
  expect(applied).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
  expect(applied).not.toHaveProperty("reply");
  await runtime.terminate("expired");
});
