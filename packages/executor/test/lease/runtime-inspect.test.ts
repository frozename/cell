import type {
  InspectedEntry,
  LeaseRuntimeOptions,
  LeaseState,
  WorkspaceApplier,
} from "@cell/executor";

import { LeaseRuntime, WorkspaceSync } from "@cell/executor";
import { expect, spyOn, test } from "bun:test";

import { FakeBackend } from "../exec/fakes.js";

function fixture(
  inspect?: WorkspaceApplier["inspect"],
  restored = true,
  failRemove = false,
): { runtime: LeaseRuntime; state: LeaseState; removed: string[] } {
  const fake = new FakeBackend();
  const state: LeaseState = { state: "active", expiresAt: 1000 };
  const removed: string[] = [];
  const applier: WorkspaceApplier = {
    ...(inspect === undefined ? {} : { inspect }),
    removeEntries: (paths) => {
      removed.push(...paths);
      return failRemove ? Promise.reject(new Error("remove failed")) : Promise.resolve();
    },
    installEntries: () => Promise.resolve(),
  };
  let id = 0;
  const options: LeaseRuntimeOptions = {
    backend: {
      flavour: fake.flavour,
      probe: () => fake.probe(),
      createLease: () =>
        Promise.resolve({
          spawn: fake.unit.spawn.bind(fake.unit),
          kill: fake.unit.kill.bind(fake.unit),
          cleanup: () => Promise.resolve(),
          workspaceApplier: applier,
        }),
    },
    leaseId: "lease",
    workspaceRoot: "/workspace",
    kind: "check",
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 },
    workspace: restored ? { origin: "restored", manifest: [], ready: false } : { origin: "fresh" },
    leaseState: () => state,
    now: () => 0,
    nextId: () => `plan-${String(++id)}`,
    publish: () => Promise.resolve({ commit: () => true }),
    allowedEnv: new Set(),
    isCredentialValue: () => false,
  };
  return { runtime: new LeaseRuntime(options), state, removed };
}

// Kills: permitting a restored unready tree containing a denied file to become ready before removal.
test("inspects restored state and removes denied files before readiness", async () => {
  let calls = 0;
  const { runtime, removed } = fixture(() => {
    calls++;
    return Promise.resolve([
      { path: ".env", type: "file", size: 0, mtimeNs: 0n, mode: 0o600, sha256: "0".repeat(64) },
    ]);
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true, reply: { remove: [".env"] } });
  expect(runtime.isReady()).toBe(false);
  expect(await runtime.syncApply({ planId: "plan-1", bytes: 1024, entries: [] })).toMatchObject({
    ok: true,
  });
  expect(removed).toEqual([".env"]);
  expect(runtime.isReady()).toBe(true);
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true, reply: { remove: [] } });
  expect(calls).toBe(1);
});

// Kills: inspecting a known fresh snapshot or treating a missing inspector as an empty retained tree.
test("fresh snapshots need no inspector but restored snapshots do", async () => {
  const fresh = fixture(undefined, false).runtime;
  const restored = fixture().runtime;
  await fresh.start();
  await restored.start();
  expect(await fresh.syncPlan([])).toMatchObject({ ok: true });
  expect(await restored.syncPlan([])).toMatchObject({ ok: false, error: { code: "unavailable" } });
});

// Kills: allowing exec or apply to overlap inspection, or reporting inspector failures instead of lease termination.
test("inspection holds exclusive access and lease errors win", async () => {
  const pending = Promise.withResolvers<readonly InspectedEntry[]>();
  const inspecting = Promise.withResolvers<undefined>();
  const { runtime, state } = fixture(() => {
    inspecting.resolve(undefined);
    return pending.promise;
  });
  await runtime.start();
  const plan = runtime.syncPlan([]);
  expect(runtime.isBusy()).toBe(true);
  await inspecting.promise;
  expect(await runtime.syncApply({ planId: "x", bytes: 0, entries: [] })).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
  expect(
    await runtime.exec({
      args: {
        execId: "exec",
        argv: ["tool"],
        cwd: ".",
        env: [],
        stdin: null,
        timeoutS: 1,
        outputMaxBytes: 100,
      },
      stdout: () => undefined,
      stderr: () => undefined,
    }),
  ).toMatchObject({ ok: false, error: { code: "unavailable" } });
  state.state = "preempted";
  pending.reject(new Error("inspection failed"));
  expect(await plan).toMatchObject({ ok: false, error: { code: "preempted" } });
});

// Kills: clearing stale paths too early or retaining them after a successful apply.
test("retains stale paths across plans and clears them after apply", async () => {
  let calls = 0;
  const { runtime } = fixture(() => {
    calls++;
    return Promise.resolve([{ path: "x", type: "other" }]);
  });
  const directory = {
    path: "x",
    type: "directory" as const,
    size: 0 as const,
    mtime: 0,
    mode: 0o755,
  };
  await runtime.start();
  expect(await runtime.syncPlan([directory])).toMatchObject({ ok: true, reply: { remove: ["x"] } });
  expect(await runtime.syncPlan([directory])).toMatchObject({ ok: true, reply: { remove: ["x"] } });
  expect(
    await runtime.syncApply({
      planId: "plan-2",
      bytes: 1024,
      entries: [{ ...directory, mtime: "0", data: new Uint8Array(), sparse: false }],
    }),
  ).toMatchObject({ ok: true });
  expect(await runtime.syncPlan([directory])).toMatchObject({ ok: true, reply: { remove: [] } });
  expect(calls).toBe(1);
});

// Kills: omitting file path/size hints, or reusing an inspection for different wanted files before apply.
test("inspects again when the wanted file size changes before apply", async () => {
  const a = {
    path: "a",
    type: "file" as const,
    size: 1,
    mode: 0o640,
    mtime: 0,
    sha256: "0".repeat(64),
  };
  const b = { path: "dir", type: "directory" as const, size: 0 as const, mode: 0o750, mtime: 0 };
  const calls: unknown[] = [];
  const { mtime: _mtime, ...retained } = a;
  const { runtime } = fixture((_signal, wanted) => {
    calls.push(wanted);
    return Promise.resolve(
      wanted?.[0]?.size === 1 ? [{ ...retained, mtimeNs: 0n }] : [{ path: "a", type: "other" }],
    );
  });
  await runtime.start();
  expect(await runtime.syncPlan([{ ...a, size: 2 }])).toMatchObject({
    ok: true,
    reply: { need: ["a"], remove: ["a"] },
  });
  expect(await runtime.syncPlan([a, b])).toMatchObject({
    ok: true,
    reply: { need: ["dir"], remove: [] },
  });
  expect(calls).toEqual([[{ path: "a", size: 2 }], [{ path: "a", size: 1 }]]);
});

// Kills: appending a new inspection's stale paths to the previous failed apply's stale list.
test("replaces stale paths after an apply failure", async () => {
  let calls = 0;
  const { runtime } = fixture(
    () => Promise.resolve([{ path: ++calls === 1 ? "x" : "y", type: "other" }]),
    true,
    true,
  );
  await runtime.start();
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true, reply: { remove: ["x"] } });
  expect(await runtime.syncApply({ planId: "plan-1", bytes: 1024, entries: [] })).toMatchObject({
    ok: false,
  });
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true, reply: { remove: ["y"] } });
  expect(calls).toBe(2);
});

// Kills: passing an unrelated signal to the inspector.
test("aborts the inspection signal on termination", async () => {
  const pending = Promise.withResolvers<readonly InspectedEntry[]>();
  const called = Promise.withResolvers<undefined>();
  let signal: AbortSignal | undefined;
  const { runtime } = fixture((received) => {
    signal = received;
    called.resolve(undefined);
    return pending.promise;
  });
  await runtime.start();
  const plan = runtime.syncPlan([]);
  await called.promise;
  const stop = runtime.terminate("preempted");
  expect(signal?.aborted).toBe(true);
  pending.resolve([]);
  expect(await plan).toMatchObject({ ok: false, error: { code: "preempted" } });
  await stop;
});

// Kills: returning unavailable when a lease ends before the missing-inspector branch runs.
test("reports termination before a missing inspector", async () => {
  for (const [reason, code] of [
    ["preempted", "preempted"],
    ["expired", "lease_invalid"],
  ] as const) {
    const { runtime } = fixture();
    await runtime.start();
    const plan = runtime.syncPlan([]);
    const stop = runtime.terminate(reason);
    expect(await plan).toMatchObject({ ok: false, error: { code } });
    await stop;
  }
});

// Kills: plan-ignores-lease-end.
test("does not return a completed inspection plan after the lease ends", async () => {
  const { runtime } = fixture(() => Promise.resolve([]));
  await runtime.start();
  const plan = Object.getOwnPropertyDescriptor(WorkspaceSync.prototype, "plan")?.value as (
    ...args: Parameters<WorkspaceSync["plan"]>
  ) => ReturnType<WorkspaceSync["plan"]>;
  let stop: Promise<unknown> | undefined;
  // The lease ends once the plan is issued, but before syncPlan can return the reply.
  const issued = spyOn(WorkspaceSync.prototype, "plan").mockImplementation(async function (
    this: WorkspaceSync,
    ...args
  ) {
    const reply = await plan.apply(this, args);
    stop = runtime.terminate("preempted");
    return reply;
  });
  try {
    expect(await runtime.syncPlan([])).toMatchObject({ ok: false, error: { code: "preempted" } });
    expect(issued).toHaveBeenCalledTimes(1);
  } finally {
    issued.mockRestore();
    await stop;
  }
});

// Kills: letting an entry past the path limits fail every plan, so that the lease could never be
// synchronized again, or leaving it out of the removals.
test("a retained tree with entries past the path limits is planned, cleaned and made ready", async () => {
  const wide = "w".repeat(256);
  const { runtime, removed } = fixture(() =>
    Promise.resolve([
      { path: wide, type: "directory", mode: 0o755, mtimeNs: 0n },
      { path: `${wide}/ref`, type: "symlink", link: "x", mtimeNs: 0n },
    ]),
  );
  await runtime.start();
  expect(await runtime.syncPlan([])).toMatchObject({
    ok: true,
    reply: { need: [], remove: [wide, `${wide}/ref`] },
  });
  expect(await runtime.syncApply({ planId: "plan-1", bytes: 1024, entries: [] })).toMatchObject({
    ok: true,
  });
  expect(removed).toEqual([wide, `${wide}/ref`]);
  expect(runtime.isReady()).toBe(true);
});

// Kills: accepting a manifest entry past the limits, inspecting before the manifest is refused, or
// refusing it with another code.
test.each([
  ["path", { path: "a".repeat(256), link: "x" }],
  ["link target", { path: "ref", link: "a".repeat(4096) }],
])("a manifest with a %s past the limits is refused before any mutation", async (_label, entry) => {
  let inspected = 0;
  const { runtime, removed } = fixture(() => {
    inspected++;
    return Promise.resolve([{ path: "old", type: "other" }]);
  });
  await runtime.start();
  expect(
    await runtime.syncPlan([{ ...entry, type: "symlink", size: 0, mtime: 0, mode: 0 }]),
  ).toMatchObject({ ok: false, error: { code: "reject" } });
  expect({ inspected, removed }).toEqual({ inspected: 0, removed: [] });
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true, reply: { remove: ["old"] } });
});
