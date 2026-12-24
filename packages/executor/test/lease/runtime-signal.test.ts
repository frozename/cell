import type {
  BackendProbe,
  ExecSignal,
  InspectedEntry,
  IsolationExit,
  IsolationSpawnOptions,
  IsolationUnit,
  LeaseState,
  WorkspacePublisher,
} from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";

const limits = { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 };

function execInput(execId: string): Parameters<LeaseRuntime["exec"]>[0] {
  return {
    args: {
      execId,
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: 5,
      outputMaxBytes: 100,
    },
    stdout: (): void => undefined,
    stderr: (): void => undefined,
  };
}

function closed(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller): void {
      controller.close();
    },
  });
}

/** One child per exec ID, each exiting only when the test says so. */
class SignalUnit implements IsolationUnit {
  readonly signals: { execId: string; sig: ExecSignal }[] = [];
  readonly exits = new Map<string, ReturnType<typeof Promise.withResolvers<IsolationExit>>>();
  readonly spawned = new Map<string, ReturnType<typeof Promise.withResolvers<undefined>>>();
  delivery: (execId: string) => Promise<boolean> = () => Promise.resolve(true);

  spawn(options: IsolationSpawnOptions): ReturnType<IsolationUnit["spawn"]> {
    const exit = Promise.withResolvers<IsolationExit>();
    this.exits.set(options.execId, exit);
    this.started(options.execId).resolve(undefined);
    return Promise.resolve({ stdout: closed(), stderr: closed(), exited: exit.promise });
  }

  started(execId: string): ReturnType<typeof Promise.withResolvers<undefined>> {
    const existing = this.spawned.get(execId);
    if (existing !== undefined) return existing;
    const created = Promise.withResolvers<undefined>();
    this.spawned.set(execId, created);
    return created;
  }

  async signal(execId: string, sig: ExecSignal): Promise<boolean> {
    this.signals.push({ execId, sig });
    return await this.delivery(execId);
  }

  kill(): Promise<void> {
    return Promise.resolve();
  }

  cleanup(): Promise<void> {
    return Promise.resolve();
  }

  exit(execId: string, rc: number): void {
    this.exits.get(execId)?.resolve({ rc, cpuS: 0, peakRssKiB: 0 });
  }
}

function fixture(unit: IsolationUnit): { runtime: LeaseRuntime; state: LeaseState } {
  const state: LeaseState = { state: "active", expiresAt: 10_000 };
  const runtime = new LeaseRuntime({
    backend: {
      flavour: "linux-container",
      probe: (): Promise<BackendProbe> => Promise.resolve({ available: true, detail: "ready" }),
      createLease: (): Promise<IsolationUnit> =>
        Promise.resolve({
          spawn: unit.spawn.bind(unit),
          kill: unit.kill.bind(unit),
          cleanup: unit.cleanup.bind(unit),
          ...(unit.signal === undefined ? {} : { signal: unit.signal.bind(unit) }),
          workspaceApplier: {
            inspect: (): Promise<readonly InspectedEntry[]> => Promise.resolve([]),
            removeEntries: (): Promise<void> => Promise.resolve(),
            installEntries: (): Promise<void> => Promise.resolve(),
          },
        }),
    },
    leaseId: "lease",
    kind: "eval",
    limits,
    workspaceRoot: "/workspace",
    workspace: { origin: "fresh" },
    now: (): number => 0,
    leaseState: (): LeaseState => state,
    nextId: (): string => "plan",
    publish: (): ReturnType<WorkspacePublisher> => Promise.resolve({ commit: (): boolean => true }),
    allowedEnv: new Set<string>(),
    isCredentialValue: (): boolean => false,
  });
  return { runtime, state };
}

async function ready(runtime: LeaseRuntime): Promise<void> {
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(await runtime.syncPlan([])).toMatchObject({ ok: true });
  expect(await runtime.syncApply({ planId: "plan", bytes: 0, entries: [] })).toMatchObject({
    ok: true,
  });
}

// Kills: advertising signal for a unit that has no exact delivery, or before a unit exists.
test("a runtime can signal only once its unit can", async () => {
  const signalling = fixture(new SignalUnit());
  expect(signalling.runtime.canSignal()).toBe(false);
  await ready(signalling.runtime);
  expect(signalling.runtime.canSignal()).toBe(true);
  const plain = new SignalUnit();
  const { runtime } = fixture({
    spawn: plain.spawn.bind(plain),
    kill: plain.kill.bind(plain),
    cleanup: plain.cleanup.bind(plain),
  });
  await ready(runtime);
  expect(runtime.canSignal()).toBe(false);
  expect(await runtime.signal("anything", "SIGINT")).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
});

// Kills: forwarding a signal for an ID that is not the live exec, or reporting it as delivered.
test("an unknown exec ID is not signalled and reaches no unit", async () => {
  const unit = new SignalUnit();
  const { runtime } = fixture(unit);
  await ready(runtime);
  expect(await runtime.signal("never-started", "SIGTERM")).toEqual({
    ok: true,
    reply: { signalled: false },
  });
  expect(unit.signals).toEqual([]);
});

// Kills: dropping the exec ID or the signal name on the way to the unit, or ignoring its answer.
test("the live exec receives exactly the requested signal once", async () => {
  const unit = new SignalUnit();
  const { runtime } = fixture(unit);
  await ready(runtime);
  const running = runtime.exec(execInput("live"));
  await unit.started("live").promise;
  expect(await runtime.signal("live", "SIGINT")).toEqual({ ok: true, reply: { signalled: true } });
  expect(unit.signals).toEqual([{ execId: "live", sig: "SIGINT" }]);
  unit.exit("live", 130);
  expect(await running).toMatchObject({ ok: true, result: { rc: 130 } });
  unit.delivery = (): Promise<boolean> => Promise.resolve(false);
  expect(await runtime.signal("live", "SIGINT")).toEqual({ ok: true, reply: { signalled: false } });
  expect(unit.signals).toHaveLength(1);
});

// Kills: keeping a finished exec targetable, so its signal lands on the exec that replaced it.
test("a signal meant for an earlier exec never reaches a later one", async () => {
  const unit = new SignalUnit();
  const { runtime } = fixture(unit);
  await ready(runtime);
  const first = runtime.exec(execInput("first"));
  await unit.started("first").promise;
  unit.exit("first", 0);
  expect(await first).toMatchObject({ ok: true, result: { rc: 0 } });
  // An exec fences off readiness; the next one needs a fresh synchronization.
  await ready(runtime);
  const second = runtime.exec(execInput("second"));
  await unit.started("second").promise;
  expect(await runtime.signal("first", "SIGKILL")).toEqual({
    ok: true,
    reply: { signalled: false },
  });
  expect(unit.signals).toEqual([]);
  unit.exit("second", 0);
  expect(await second).toMatchObject({ ok: true, result: { rc: 0 } });
});

// Kills: retrying a delivery whose outcome is unknown, or reporting it as signalled or not.
test("a failed delivery is reported unavailable and never retried", async () => {
  const unit = new SignalUnit();
  const { runtime } = fixture(unit);
  await ready(runtime);
  const running = runtime.exec(execInput("live"));
  await unit.started("live").promise;
  unit.delivery = (): Promise<boolean> => Promise.reject(new Error("delivery unconfirmed"));
  expect(await runtime.signal("live", "SIGTERM")).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
  expect(unit.signals).toEqual([{ execId: "live", sig: "SIGTERM" }]);
  unit.exit("live", 0);
  await running;
});

// Kills: signalling through a lease that has already ended.
test("an ended lease refuses to signal", async () => {
  const unit = new SignalUnit();
  const { runtime, state } = fixture(unit);
  await ready(runtime);
  const running = runtime.exec(execInput("live"));
  await unit.started("live").promise;
  state.state = "released";
  expect(await runtime.signal("live", "SIGINT")).toMatchObject({
    ok: false,
    error: { code: "lease_invalid" },
  });
  expect(unit.signals).toEqual([]);
  unit.exit("live", 0);
  await running;
});
