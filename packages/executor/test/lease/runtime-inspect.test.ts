import type {
  InspectedEntry,
  LeaseRuntimeOptions,
  LeaseState,
  WorkspaceApplier,
} from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";

import { FakeBackend } from "../exec/fakes.js";

function fixture(
  inspect?: WorkspaceApplier["inspect"],
  restored = true,
): { runtime: LeaseRuntime; state: LeaseState; removed: string[] } {
  const fake = new FakeBackend();
  const state: LeaseState = { state: "active", expiresAt: 1000 };
  const removed: string[] = [];
  const applier: WorkspaceApplier = {
    ...(inspect === undefined ? {} : { inspect }),
    removeEntries: (paths) => {
      removed.push(...paths);
      return Promise.resolve();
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
  const { runtime, state } = fixture(() => pending.promise);
  await runtime.start();
  const plan = runtime.syncPlan([]);
  expect(runtime.isBusy()).toBe(true);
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
        env: {},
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
