import type {
  BackendProbe,
  IsolationBackend,
  IsolationLeaseOptions,
  IsolationUnit,
  LeaseRuntimeOptions,
  LeaseState,
  WorkspaceApplier,
} from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeBackend } from "../exec/fakes.js";

const limits = { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 };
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
  };
  events: { creates: number; cleanups: number; commits: number; retired: string[] };
  unit: FakeBackend["unit"];
  state: LeaseState;
}

function fixture(root = "/workspace", applier = true): Fixture {
  const fake = new FakeBackend();
  const { unit } = fake;
  const state: LeaseState = { state: "active", expiresAt: 10_000 };
  const events = { creates: 0, cleanups: 0, commits: 0, retired: [] as string[] };
  const controls = {
    create: (_options: IsolationLeaseOptions): Promise<void> => Promise.resolve(),
    cleanup: (): Promise<void> => Promise.resolve(),
    install: (_signal?: AbortSignal): Promise<void> => Promise.resolve(),
  };
  const workspaceApplier: WorkspaceApplier = {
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
  const options: LeaseRuntimeOptions = {
    backend,
    leaseId: "lease",
    kind: "check",
    limits,
    workspaceRoot: root,
    now: () => 0,
    leaseState: () => state,
    nextId: () => "plan",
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
  };
  return { runtime: new LeaseRuntime(options), options, controls, events, unit, state };
}

function unavailable(value: unknown): void {
  expect(value).toMatchObject({ ok: false, error: { code: "unavailable" } });
}

async function ready(runtime: LeaseRuntime): Promise<void> {
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(runtime.syncPlan([], [])).toEqual({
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
  unavailable(runtime.syncPlan([]));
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
  expect(runtime.syncPlan([], [])).toMatchObject({ ok: true });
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
  unavailable(runtime.syncPlan([]));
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
  unavailable(runtime.syncPlan([]));
  unavailable(await runtime.start());
  controls.cleanup = (): Promise<void> => Promise.reject(new Error("cleanup failed"));
  await runtime.terminate("released");
  expect(events.retired).toHaveLength(1);
  expect(events).toMatchObject({ creates: 1, cleanups: 1 });
});

// Kills: treating failed creation with uncertain isolation cleanup as retryable.
test("a backend createLease retirement sentinel retires without exposing backend details", async () => {
  const { runtime, controls, events } = fixture();
  controls.create = (): Promise<void> =>
    Promise.reject(new Error("slot must be retired: backend diagnostic"));
  unavailable(await runtime.start());
  expect(runtime.isRetired()).toBe(true);
  unavailable(await runtime.start());
  unavailable(await runtime.exec(input));
  expect(events.retired).toHaveLength(1);
  expect(events).toMatchObject({ creates: 1 });
});

// Kills: treating cleanup failure as successful reuse or skipping a late-acquired unit's cleanup.
test("termination waits for in-flight creation and retires on cleanup failure", async () => {
  const { runtime, controls, events } = fixture();
  const creating = Promise.withResolvers<undefined>();
  controls.create = (): Promise<void> => creating.promise;
  controls.cleanup = (): Promise<void> => Promise.reject(new Error("cleanup failed"));
  const start = runtime.start();
  await Bun.sleep(0);
  expect(events.creates).toBe(1);
  const stop = runtime.terminate("preempted");
  creating.resolve(undefined);
  expect(await start).toMatchObject({ ok: false, error: { code: "preempted" } });
  await stop;
  expect(runtime.isRetired()).toBe(true);
  expect(events.retired).toHaveLength(1);
  expect(events).toMatchObject({ cleanups: 1 });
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
  const { runtime } = fixture();
  expect(await runtime.start()).toMatchObject({ ok: true });
  expect(runtime.syncPlan([])).toMatchObject({ ok: false, error: { code: "reject" } });
  expect(
    runtime.syncPlan(
      [],
      [
        {
          path: ".env",
          type: "file",
          size: 0,
          mtime: 0,
          mode: 0o600,
          sha256: "0".repeat(64),
        },
      ],
    ),
  ).toEqual({ ok: true, reply: { planId: "plan", need: [], remove: [".env"] } });
  await runtime.terminate("released");
});
