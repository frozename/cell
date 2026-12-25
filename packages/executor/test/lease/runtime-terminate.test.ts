import type {
  BackendProbe,
  IsolationBackend,
  IsolationUnit,
  LeaseRuntimeOptions,
  LeaseState,
  WorkspaceApplier,
} from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";

import { FakeBackend } from "../exec/fakes.js";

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

async function outcome(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

type Latch = ReturnType<typeof Promise.withResolvers<undefined>>;

interface Fixture {
  readonly runtime: LeaseRuntime;
  /** Every removal attempt the unit received, settled by the test. */
  readonly removals: Latch[];
  readonly retired: string[];
  readonly creates: () => number;
}

const applier: WorkspaceApplier = {
  removeEntries: () => Promise.resolve(),
  installEntries: () => Promise.resolve(),
};

function fixture(overrides: Partial<LeaseRuntimeOptions> = {}): Fixture {
  const fake = new FakeBackend();
  const removals: Latch[] = [];
  const retired: string[] = [];
  let creates = 0;
  const backend: IsolationBackend = {
    flavour: fake.flavour,
    probe: (): Promise<BackendProbe> => fake.probe(),
    createLease: (): Promise<IsolationUnit> => {
      creates += 1;
      return Promise.resolve({
        spawn: fake.unit.spawn.bind(fake.unit),
        kill: fake.unit.kill.bind(fake.unit),
        cleanup: async (): Promise<void> => {
          const removal = Promise.withResolvers<undefined>();
          removals.push(removal);
          await removal.promise;
        },
        workspaceApplier: applier,
      });
    },
  };
  const runtime = new LeaseRuntime({
    backend,
    leaseId: "lease",
    kind: "check",
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 },
    workspaceRoot: "/workspace",
    workspace: { origin: "fresh" },
    now: (): number => 0,
    leaseState: (): LeaseState => ({ state: "active", expiresAt: 10_000 }),
    nextId: (): string => "plan",
    publish: (): ReturnType<LeaseRuntimeOptions["publish"]> =>
      Promise.resolve({ commit: (): boolean => true }),
    allowedEnv: new Set<string>(),
    isCredentialValue: (): boolean => false,
    onRetire: (reason: string): void => {
      retired.push(reason);
    },
    ...overrides,
  });
  return { runtime, removals, retired, creates: () => creates };
}

/** Waits until the unit has received `count` removal attempts, then returns the latest one. */
async function attempt(f: Fixture, count: number): Promise<Latch> {
  for (let turn = 0; turn < 50 && f.removals.length < count; turn += 1) await Bun.sleep(1);
  expect(f.removals).toHaveLength(count);
  const latest = f.removals.at(-1);
  if (latest === undefined) throw new Error("the unit received no removal attempt");
  return latest;
}

// Kills: memoising a failed removal, dropping the unit after it, running a second removal beside
// one still in flight, repeating a proven removal, or clearing the retirement once removal lands.
test("termination shares a running removal, retries a failed one and keeps a proven one", async () => {
  const f = fixture();
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  const first = f.runtime.terminate("preempted");
  const beside = f.runtime.terminate("released");
  (await attempt(f, 1)).reject(new Error("removal failed"));
  await Promise.all([first, beside]);
  expect(f.removals).toHaveLength(1);
  expect(f.runtime.isCleanupUnproven()).toBe(true);
  expect(f.runtime.isBusy()).toBe(false);

  const second = f.runtime.terminate("released");
  const sharing = f.runtime.terminate("released");
  const removal = await attempt(f, 2);
  expect(f.runtime.isBusy()).toBe(true);
  expect(f.runtime.isCleanupUnproven()).toBe(true);
  removal.resolve(undefined);
  await Promise.all([second, sharing]);
  expect(f.runtime.isCleanupUnproven()).toBe(false);

  await f.runtime.terminate("released");
  expect(f.removals).toHaveLength(2);
  expect(f.runtime.isRetired()).toBe(true);
  expect(f.retired).toEqual(["Lease cleanup could not be proven"]);
});

// Kills: reopening the lease between removal attempts, starting a second unit over the one whose
// removal is unproven, or replacing the first reason the lease ended with a later sweep's.
test("a lease between removal attempts stays ended and starts nothing", async () => {
  const f = fixture();
  await f.runtime.start();
  const stop = f.runtime.terminate("preempted");
  (await attempt(f, 1)).reject(new Error("removal failed"));
  await stop;
  const ended = { ok: false, error: { code: "preempted" } };
  expect(await f.runtime.start()).toMatchObject(ended);
  expect(await f.runtime.syncPlan([])).toMatchObject(ended);
  const retry = f.runtime.terminate("released");
  expect(await f.runtime.start()).toMatchObject(ended);
  (await attempt(f, 2)).resolve(undefined);
  await retry;
  expect(await f.runtime.start()).toMatchObject(ended);
  expect(f.creates()).toBe(1);
});

// Kills: failing a termination, or every later one, with the error of an operation it waited for,
// although the unit's removal is proven.
test("an operation that rejects while termination waits does not decide the termination", async () => {
  let failing = false;
  const f = fixture({
    clock: {
      now: (): number => {
        if (failing) throw new Error("clock unavailable");
        return 0;
      },
      schedule: (): (() => void) => () => undefined,
    },
  });
  await f.runtime.start();
  const plan = await f.runtime.syncPlan([]);
  if (!plan.ok) throw new Error("expected a plan");
  const { planId } = plan.reply;
  expect(await f.runtime.syncApply({ planId, bytes: 1024, entries: [] })).toMatchObject({
    ok: true,
  });
  const executing = outcome(f.runtime.exec(input));
  await Bun.sleep(1);
  failing = true;
  const stop = outcome(f.runtime.terminate("released"));
  (await attempt(f, 1)).resolve(undefined);
  expect(await executing).toBe("clock unavailable");
  expect(await stop).toBe("resolved");
  expect(f.runtime.isCleanupUnproven()).toBe(false);
});

/** A backend whose createLease leaves a unit it could not remove, with that unit's removal. */
function unprovenCreation(removeUnit?: () => Promise<void>): IsolationBackend {
  const fake = new FakeBackend();
  const failure = new Error("slot must be retired: failed lease release");
  return {
    flavour: fake.flavour,
    probe: (): Promise<BackendProbe> => fake.probe(),
    createLease: (): Promise<IsolationUnit> =>
      Promise.reject(removeUnit === undefined ? failure : Object.assign(failure, { removeUnit })),
  };
}

// Kills: dropping the removal a failed creation handed over, memoising its failure, running it
// twice at once or again once proven, or returning the slot to service after it.
test("termination retries the removal a failed creation left unproven", async () => {
  const removals: Latch[] = [];
  const backend = unprovenCreation(async () => {
    const removal = Promise.withResolvers<undefined>();
    removals.push(removal);
    await removal.promise;
  });
  const f = { ...fixture({ backend }), removals };
  expect(await f.runtime.start()).toMatchObject({ ok: false, error: { code: "unavailable" } });
  expect(f.runtime.isCleanupUnproven()).toBe(true);
  const first = f.runtime.terminate("released");
  (await attempt(f, 1)).reject(new Error("removal failed"));
  await first;
  expect(f.runtime.isCleanupUnproven()).toBe(true);
  const second = f.runtime.terminate("released");
  const sharing = f.runtime.terminate("released");
  const removal = await attempt(f, 2);
  expect(f.runtime.isBusy()).toBe(true);
  removal.resolve(undefined);
  await Promise.all([second, sharing]);
  await f.runtime.terminate("released");
  expect(removals).toHaveLength(2);
  expect(f.runtime.isCleanupUnproven()).toBe(false);
  expect(f.runtime.isRetired()).toBe(true);
  expect(f.retired).toEqual(["Lease creation cleanup could not be proven"]);
});

// Kills: reporting a failed creation as cleaned when its backend offered no removal to prove it.
test("a failed creation without a removal stays unproven", async () => {
  const f = fixture({ backend: unprovenCreation() });
  await f.runtime.start();
  await f.runtime.terminate("released");
  await f.runtime.terminate("released");
  expect(f.runtime.isCleanupUnproven()).toBe(true);
});

// Kills: keeping a termination that rejected because the embedder's retirement callback threw,
// so no later termination asks for the removal again.
test("a retirement callback that throws does not stop later removal attempts", async () => {
  const f = fixture({
    onRetire: (): void => {
      throw new Error("callback failed");
    },
  });
  await f.runtime.start();
  const first = outcome(f.runtime.terminate("released"));
  (await attempt(f, 1)).reject(new Error("removal failed"));
  expect(await first).toBe("callback failed");
  const second = outcome(f.runtime.terminate("released"));
  (await attempt(f, 2)).resolve(undefined);
  expect(await second).toBe("resolved");
  expect(f.runtime.isCleanupUnproven()).toBe(false);
});
