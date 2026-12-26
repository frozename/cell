import type { ManifestEntry } from "@cell/contract";
import type { InspectedEntry, LeaseRuntimeOptions, LeaseState } from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";

import { FakeBackend } from "../exec/fakes.js";
import { turnsDuring } from "../workspace/turns.js";

const manifest = Array.from({ length: 2000 }, (_, index): ManifestEntry => {
  return { path: `d${String(index)}`, type: "directory", size: 0, mtime: 0, mode: 0o755 };
});
const retained = manifest.map(({ path }): InspectedEntry => {
  return { path: `${path}x`, type: "directory", mtimeNs: 0n, mode: 0o755 };
});

async function started(): Promise<LeaseRuntime> {
  const fake = new FakeBackend();
  const state: LeaseState = { state: "active", expiresAt: 1000 };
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
          workspaceApplier: {
            inspect: () => Promise.resolve(retained),
            removeEntries: () => Promise.resolve(),
            installEntries: () => Promise.resolve(),
          },
        }),
    },
    leaseId: "lease",
    workspaceRoot: "/workspace",
    kind: "check",
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 },
    workspace: { origin: "restored", manifest: [], ready: false },
    leaseState: () => state,
    now: () => 0,
    nextId: () => `plan-${String(++id)}`,
    publish: () => Promise.resolve({ commit: () => true }),
    allowedEnv: new Set(),
    isCredentialValue: () => false,
  };
  const runtime = new LeaseRuntime(options);
  expect(await runtime.start()).toMatchObject({ ok: true });
  return runtime;
}

const exec = {
  args: {
    execId: "exec",
    argv: ["tool"] as [string],
    cwd: ".",
    env: {},
    stdin: null,
    timeoutS: 1,
    outputMaxBytes: 100,
  },
  stdout: (): void => undefined,
  stderr: (): void => undefined,
};

// Kills: giving up exclusive access at a yield of a plan, so that a command, an apply or another
// plan could change the workspace the plan is calculated from.
test("a plan holds exclusive access at every one of its yields", async () => {
  const runtime = await started();
  const others: Promise<unknown>[] = [];
  const idle: number[] = [];
  const { outcome, turns } = await turnsDuring(
    () => runtime.syncPlan(manifest),
    (turn) => {
      if (!runtime.isBusy()) idle.push(turn);
      others.push(
        runtime.exec(exec),
        runtime.syncApply({ planId: "plan-1", bytes: 0, entries: [] }),
        runtime.syncPlan([]),
      );
    },
  );
  expect(turns).toBeGreaterThan(20);
  expect(idle).toEqual([]);
  for (const refused of await Promise.all(others))
    expect(refused).toMatchObject({ ok: false, error: { code: "unavailable" } });
  expect(outcome).toMatchObject({ ok: true, reply: { planId: "plan-1" } });
  expect(runtime.isBusy()).toBe(false);
});

// Kills: going on with a plan past the yield at which its lease ends, answering with it, or losing
// how the lease ended.
test.each([
  ["preempted", "preempted"],
  ["expired", "lease_invalid"],
] as const)("a lease that is %s at any yield of a plan ends it", async (reason, code) => {
  let ended = 0;
  for (let at = 1; at === ended + 1; at += 1) {
    const runtime = await started();
    const stops: Promise<unknown>[] = [];
    const { outcome, turns } = await turnsDuring(
      () => runtime.syncPlan(manifest),
      (turn) => {
        if (turn === at) stops.push(runtime.terminate(reason));
      },
    );
    await Promise.all(stops);
    if (stops.length === 0) continue;
    ended = at;
    expect(outcome).toMatchObject({ ok: false, error: { code } });
    expect(turns - at).toBeLessThan(3);
  }
  expect(ended).toBeGreaterThan(20);
});
