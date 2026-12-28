import type { FillOutcome, LeaseRuntimeOptions } from "@cell/executor";

import { PrepareResponseSchema } from "@cell/contract";
import { derivePrepareNamespace, LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";

import { FakeBackend, FakeClock } from "../exec/fakes.js";
import { built, scenario } from "../prepare/run-fakes.js";

const execInput = {
  args: {
    execId: "check",
    argv: ["tool"] as [string],
    cwd: ".",
    env: [],
    stdin: null,
    timeoutS: 5,
    outputMaxBytes: 100,
  },
  stdout: (): void => undefined,
  stderr: (): void => undefined,
};
const nowMs = 123_456;
const expiresAt = 500_000;
const notImplemented = "Prepare not implemented for this node/class";
const buildFailed = { ok: false, reason: "build_failed", detail: "Synthetic failure" } as const;

type Fixture = Omit<ReturnType<typeof scenario>, "clock"> & {
  runtime: LeaseRuntime;
  unit: FakeBackend["unit"];
  clock: FakeClock;
  args: Parameters<LeaseRuntime["prepare"]>[0];
};

function fixture({ cache = true, dependencies = true, now = (): number => nowMs } = {}): Fixture {
  const f = scenario();
  const backend = new FakeBackend();
  const clock = new FakeClock();
  const retired: string[] = [];
  const { ctx } = f;
  const options: LeaseRuntimeOptions = {
    backend: {
      flavour: backend.flavour,
      probe: () => backend.probe(),
      async createLease(options) {
        const unit = await backend.createLease(options);
        return {
          spawn: unit.spawn.bind(unit),
          kill: unit.kill.bind(unit),
          cleanup: unit.cleanup.bind(unit),
          workspaceApplier: {
            removeEntries: (): Promise<void> => {
              f.calls.push("removeEntries");
              return Promise.resolve();
            },
            installEntries: () => Promise.resolve(),
          },
          ...(dependencies ? { dependencies: f.preparer } : {}),
        };
      },
    },
    leaseId: ctx.leaseId,
    kind: ctx.kind,
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 },
    workspaceRoot: "/workspace",
    workspace: { origin: "fresh" },
    leaseState: () => ({ state: "active", expiresAt }),
    now,
    clock,
    nextId: () => "plan",
    publish: () => Promise.resolve({ commit: () => true }),
    allowedEnv: new Set<string>(),
    isCredentialValue: () => false,
    onRetire: (reason) => {
      retired.push(reason);
    },
    ...(cache
      ? {
          dependencyCache: {
            client: ctx.client,
            store: ctx.store,
            locks: ctx.locks,
            slots: ctx.slots,
            prepareNetwork: ctx.prepareNetwork,
          },
        }
      : {}),
  };
  const args = { bun: ctx.bun, lockfileDigest: ctx.lockfileDigest };
  return { ...f, runtime: new LeaseRuntime(options), unit: backend.unit, clock, retired, args };
}

function unavailable(value: unknown, message?: string): void {
  expect(value).toMatchObject({
    ok: false,
    error: { code: "unavailable", ...(message === undefined ? {} : { message }) },
  });
}

async function plan(runtime: LeaseRuntime): Promise<Parameters<LeaseRuntime["syncApply"]>[0]> {
  const result = await runtime.syncPlan([]);
  if (!result.ok) throw new Error(result.error.message);
  return { planId: result.reply.planId, entries: [], bytes: 1024 };
}

async function ready(runtime: LeaseRuntime): Promise<void> {
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(await runtime.syncApply(await plan(runtime))).toMatchObject({ ok: true });
  expect(runtime.isReady()).toBe(true);
}

// Kills: advertising or running prepare without a store or lock set.
test("prepare without a dependency cache configuration cannot use the preparer", async () => {
  const { runtime, args, calls } = fixture({ cache: false });
  await ready(runtime);
  expect(runtime.canPrepare()).toBe(false);
  calls.length = 0;
  unavailable(await runtime.prepare(args), notImplemented);
  expect(calls).toEqual([]);
});

// Kills: advertising or crashing on an absent preparer.
test("prepare without a unit preparer is unavailable", async () => {
  const { runtime, args, calls } = fixture({ dependencies: false });
  await ready(runtime);
  expect(runtime.canPrepare()).toBe(false);
  calls.length = 0;
  unavailable(await runtime.prepare(args), notImplemented);
  expect(calls).toEqual([]);
});

// Kills: conflating prepare capability with readiness or dropping the guard on execution.
test("prepare cannot read inputs before sync or during a held exec", async () => {
  const { runtime, args, calls, unit } = fixture();
  expect(runtime.canPrepare()).toBe(false);
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(runtime.canPrepare()).toBe(true);
  unavailable(await runtime.prepare(args));
  expect(calls).toEqual([]);
  await ready(runtime);
  calls.length = 0;
  const running = runtime.exec(execInput);
  try {
    await Bun.sleep(0);
    expect(unit.spawns).toHaveLength(1);
    unavailable(await runtime.prepare(args));
    expect(calls).toEqual([]);
  } finally {
    unit.exit();
    unit.closePipes();
    await running;
  }
});

// Kills: omitting secs or timing only work after the tuple lock wait.
test("prepare reports elapsed wall time including a held tuple lock", async () => {
  const { runtime, args, clock, store, ctx, tuple, views, preparer, calls } = fixture();
  await ready(runtime);
  const expected = { ...tuple, namespace: derivePrepareNamespace(ctx.client, ctx.kind) };
  const unblock = await ctx.locks.exclusive(expected, ctx.signal);
  const read = Promise.withResolvers<undefined>();
  preparer.onReadInputs = (): void => {
    read.resolve(undefined);
  };
  const preparing = runtime.prepare(args);
  try {
    await Promise.race([read.promise, preparing]);
    await Bun.sleep(0);
    expect(calls).not.toContain("fill");
    clock.advance(1500);
  } finally {
    unblock();
  }
  const reply = await preparing;
  expect(reply).toEqual({ ok: true, reply: { cacheKey: tuple.cacheKey, hit: false, secs: 1.5 } });
  if (reply.ok) expect(PrepareResponseSchema.safeParse(reply.reply).success).toBe(true);
  expect(store.views.get(ctx.leaseId)).toEqual({ ...expected, members: views.members });
  expect(runtime.isReady()).toBe(true);
});

// Kills: deriving the namespace from the lease ID or caller fields, or duplicating the view write.
test("prepare persists the authenticated client and kind tuple exactly once", async () => {
  const { runtime, args, store, ctx, tuple, views, calls } = fixture();
  await ready(runtime);
  const request = { ...args, client: "untrusted", namespace: "wrong", cacheKey: "z".repeat(64) };
  expect(await runtime.prepare(request)).toMatchObject({ ok: true });
  expect(store.views.get(ctx.leaseId)).toEqual({
    client: ctx.client,
    namespace: derivePrepareNamespace(ctx.client, ctx.kind),
    cacheKey: tuple.cacheKey,
    members: views.members,
  });
  expect(calls.filter((call) => call === "setView")).toEqual(["setView"]);
});

// Kills: passing milliseconds as nowS or running prepare outside run().
test("prepare reserves the runtime and quarantines a failed fill in epoch seconds", async () => {
  const { runtime, args, preparer, store, ctx, tuple } = fixture();
  await ready(runtime);
  const filling = Promise.withResolvers<undefined>();
  const hold = Promise.withResolvers<FillOutcome>();
  preparer.onFill = (): Promise<FillOutcome> => {
    filling.resolve(undefined);
    return hold.promise;
  };
  const preparing = runtime.prepare(args);
  try {
    await Promise.race([filling.promise, preparing]);
    expect(runtime.isBusy()).toBe(true);
  } finally {
    hold.resolve(buildFailed);
    await preparing;
  }
  unavailable(await preparing);
  expect(runtime.isBusy()).toBe(false);
  expect(store.failures.size).toBe(1);
  expect(
    store.quarantinedUntil(
      { ...tuple, namespace: derivePrepareNamespace(ctx.client, ctx.kind) },
      Math.floor(nowMs / 1000),
    ),
  ).toBe(Math.floor(nowMs / 1000) + 600);
});

// Kills: using the wrong abort signal, quarantining a terminated fill, or succeeding after termination.
test.each(["preempted", "released"] as const)(
  "%s during prepare aborts a held fill",
  async (reason) => {
    const { runtime, args, preparer, store, calls } = fixture();
    await ready(runtime);
    const filling = Promise.withResolvers<AbortSignal>();
    const hold = Promise.withResolvers<FillOutcome>();
    preparer.onFill = (signal): Promise<FillOutcome> => {
      filling.resolve(signal);
      return hold.promise;
    };
    const preparing = runtime.prepare(args);
    try {
      const signal = await Promise.race([filling.promise, preparing]);
      if (!(signal instanceof AbortSignal)) throw new Error("Fill did not start");
      const stopped = runtime.terminate(reason);
      expect(signal.aborted).toBe(true);
      hold.resolve(buildFailed);
      await stopped;
      expect(await preparing).toMatchObject({
        ok: false,
        error: { code: reason === "preempted" ? "preempted" : "lease_invalid" },
      });
      expect(calls).not.toContain("quarantine");
      expect(store.failures.size).toBe(0);
    } finally {
      hold.resolve(built);
      await preparing;
    }
  },
);

// Kills: prepare-lease-error-noop.
test("expiry during a held fill prevents prepare from publishing a view", async () => {
  let now = expiresAt - 1;
  const { runtime, args, preparer, calls, store } = fixture({ now: () => now });
  await ready(runtime);
  const filling = Promise.withResolvers<AbortSignal>();
  const hold = Promise.withResolvers<FillOutcome>();
  preparer.onFill = (signal): Promise<FillOutcome> => {
    filling.resolve(signal);
    return hold.promise;
  };
  const preparing = runtime.prepare(args);
  try {
    const signal = await Promise.race([filling.promise, preparing]);
    if (!(signal instanceof AbortSignal)) throw new Error("Fill did not start");
    now = expiresAt;
    expect(signal.aborted).toBe(false);
  } finally {
    hold.resolve(built);
    await preparing;
  }
  expect(await preparing).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
  expect(calls).not.toContain("setView");
  expect(store.views.size).toBe(0);
});

// Kills: prepare-retire-noop or treating a retirement-required fill failure as an ordinary refusal.
test("an unproven fill retires the runtime without exposing a view", async () => {
  const { runtime, args, preparer, retired, calls } = fixture();
  await ready(runtime);
  preparer.onFill = (): never => {
    throw new Error("slot must be retired: x");
  };
  unavailable(await runtime.prepare(args));
  expect(runtime.isRetired()).toBe(true);
  expect(retired).toEqual(["Dependency prepare could not prove slot state"]);
  expect(calls).not.toContain("expose");
  expect(calls).not.toContain("setView");
});

// Kills: skipping detach or detaching after apply begins.
test("resync detaches member views and clears the receipt before applying", async () => {
  const { runtime, calls, preparer, views, store, ctx, tuple } = fixture();
  await ready(runtime);
  const apply = await plan(runtime);
  preparer.views = views;
  store.setView(ctx.leaseId, { ...tuple, members: views.members });
  calls.length = 0;
  expect(await runtime.syncApply(apply)).toMatchObject({ ok: true });
  expect(calls).toEqual(["expose", "setView", "removeEntries"]);
  expect(preparer.exposed).toEqual([null]);
  expect(store.views.has(ctx.leaseId)).toBe(false);
});

// Kills: detaching a root-only view or recreating the unit when no view is mounted.
test.each(["root-only", "absent"] as const)("resync skips detach when view is %s", async (view) => {
  const { runtime, calls, preparer, views, store, ctx, tuple } = fixture();
  await ready(runtime);
  const apply = await plan(runtime);
  if (view === "root-only") {
    preparer.views = { ...views, members: [] };
    store.setView(ctx.leaseId, { ...tuple, members: [] });
  }
  calls.length = 0;
  expect(await runtime.syncApply(apply)).toMatchObject({ ok: true });
  expect(calls).toEqual(["removeEntries"]);
  expect(preparer.exposed).toEqual([]);
  expect(store.views.has(ctx.leaseId)).toBe(view === "root-only");
});

// Kills: ignoring an unprovable detach, applying after detach fails, or preparing on a retired runtime.
test("an unproven detach retires the runtime without applying or clearing the view", async () => {
  const { runtime, args, calls, preparer, views, store, tuple, ctx, retired } = fixture();
  await ready(runtime);
  const apply = await plan(runtime);
  preparer.views = views;
  preparer.onExpose = (): never => {
    throw new Error("slot must be retired: synthetic detach refusal");
  };
  store.setView(ctx.leaseId, { ...tuple, members: views.members });
  calls.length = 0;
  unavailable(await runtime.syncApply(apply));
  expect(runtime.isRetired()).toBe(true);
  expect(retired).toEqual(["Dependency view detach could not be proven"]);
  expect(store.views.has(ctx.leaseId)).toBe(true);
  unavailable(await runtime.prepare(args));
  expect(calls).toEqual(["expose"]);
});

// Kills: requiring a colon suffix to recognize an unproven detach.
test("a bare retirement error during detach retires the runtime before sync applies", async () => {
  const { runtime, calls, preparer, views, retired } = fixture();
  await ready(runtime);
  const apply = await plan(runtime);
  preparer.views = views;
  preparer.onExpose = (): never => {
    throw new Error("slot must be retired");
  };
  calls.length = 0;
  unavailable(await runtime.syncApply(apply));
  expect(runtime.isRetired()).toBe(true);
  expect(retired).toEqual(["Dependency view detach could not be proven"]);
  expect(calls).toEqual(["expose"]);
});
