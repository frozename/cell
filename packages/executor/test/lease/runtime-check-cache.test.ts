import type {
  CheckCacheOptions,
  DependencyPreparer,
  InspectedEntry,
  IsolationChild,
  IsolationLeaseOptions,
  IsolationUnit,
  LeaseRuntimeOptions,
  RevalidationRow,
  ShadowOutcome,
  StructuredExecResult,
} from "@cell/executor";

import { CheckResultCache, LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";

const toolchain = {
  bun: "1.4.3",
  imageDigest: "sha256:" + "a".repeat(64),
  os: "linux",
  arch: "amd64",
};
const source = {
  path: "a.test.ts",
  type: "file",
  size: 4,
  mtimeNs: 0n,
  mode: 0o644,
  sha256: "b".repeat(64),
} as const satisfies InspectedEntry;

function unused(): Promise<never> {
  return Promise.reject(new Error("not used by the check cache"));
}

const dependencies: DependencyPreparer = {
  platform: { imageDigest: toolchain.imageDigest, os: "linux", arch: "amd64" },
  registryIdentity: "registry",
  registryOrigins: [],
  fetchPermitted: false,
  readInputs: unused,
  checkEntry: unused,
  discard: unused,
  suspend: unused,
  fill: unused,
  expose: unused,
  currentViews: () => null,
};

interface Harness {
  readonly runtime: LeaseRuntime;
  /** Backend and readiness effects, in the order the runtime caused them. */
  readonly events: string[];
  readonly controls: { tree: readonly RevalidationRow[]; beforeInspect: () => Promise<void> };
}

function harness(
  checkCache: CheckCacheOptions | undefined,
  kind: IsolationLeaseOptions["kind"] = "check",
): Harness {
  const events: string[] = [];
  const controls: Harness["controls"] = {
    tree: [source],
    beforeInspect: () => Promise.resolve(),
  };
  const unit: IsolationUnit = {
    spawn: (): Promise<IsolationChild> => {
      events.push("spawn");
      return Promise.resolve({
        stdout: new Blob(["pass\n"]).stream(),
        stderr: new Blob(["log\n"]).stream(),
        exited: Promise.resolve({ rc: 0, cpuS: 0, peakRssKiB: 0 }),
      });
    },
    kill: () => Promise.resolve(),
    cleanup: () => Promise.resolve(),
    dependencies,
    workspaceApplier: {
      inspect: () => Promise.resolve([]),
      inspectComplete: async (): Promise<readonly RevalidationRow[]> => {
        events.push("inspect");
        await controls.beforeInspect();
        return controls.tree;
      },
      removeEntries: () => Promise.resolve(),
      installEntries: () => Promise.resolve(),
    },
  };
  let plans = 0;
  const options: LeaseRuntimeOptions = {
    backend: {
      flavour: "linux-container",
      probe: () => Promise.resolve({ available: true, detail: "ready" }),
      createLease: () => Promise.resolve(unit),
    },
    leaseId: "lease",
    kind,
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 },
    workspaceRoot: "/workspace",
    workspace: { origin: "fresh" },
    leaseState: () => ({ state: "active", expiresAt: 10_000 }),
    now: () => 0,
    nextId: () => `plan-${String(++plans)}`,
    publish: () => Promise.resolve({ commit: () => true }),
    beforeMutation: () => {
      events.push("unready");
      return 1;
    },
    allowedEnv: new Set<string>(),
    isCredentialValue: () => false,
    ...(checkCache === undefined ? {} : { checkCache }),
  };
  return { runtime: new LeaseRuntime(options), events, controls };
}

// An exec leaves the workspace unready, so every check follows its own sync as a client's does.
async function sync(runtime: LeaseRuntime): Promise<void> {
  expect(await runtime.start()).toMatchObject({ ok: true });
  const plan = await runtime.syncPlan([]);
  if (!plan.ok) throw new Error(plan.error.message);
  const applied = await runtime.syncApply({ planId: plan.reply.planId, bytes: 0, entries: [] });
  expect(applied).toMatchObject({ ok: true });
}

function exec(runtime: LeaseRuntime, output: string[] = []): Promise<StructuredExecResult> {
  const keep = (bytes: Uint8Array): void => {
    output.push(new TextDecoder().decode(bytes));
  };
  return runtime.exec({
    args: {
      execId: "check",
      argv: ["bun", "test"],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: 5,
      outputMaxBytes: 100,
    },
    stdout: keep,
    stderr: keep,
  });
}

interface Checked {
  readonly result: StructuredExecResult;
  readonly output: string[];
  readonly events: string[];
}

async function check({ runtime, events }: Harness): Promise<Checked> {
  await sync(runtime);
  events.length = 0;
  const output: string[] = [];
  const result = await exec(runtime, output);
  return { result, output: output.sort(), events: [...events] };
}

function shadow(
  outcomes: ShadowOutcome[],
  cache = new CheckResultCache({ maxEntries: 8, maxBytes: 1 << 16 }),
  scope = "client-a",
): CheckCacheOptions {
  return {
    cache,
    mode: "shadow",
    toolchain,
    scope,
    onShadow: (outcome): void => {
      outcomes.push(outcome);
    },
  };
}

// Kills: consulting a cache, or inspecting the workspace, on a lease that was given none.
test("without a check cache an exec only invalidates readiness and spawns", async () => {
  const plain = harness(undefined);
  const first = await check(plain);
  const second = await check(plain);
  for (const run of [first, second]) {
    expect(run.events).toEqual(["unready", "spawn"]);
    expect(run.result).toMatchObject({ ok: true, result: { rc: 0, timedOut: false } });
    expect(run.output).toEqual(["log\n", "pass\n"]);
  }
});

// Kills: leaving exec on the uncached path, dropping the unit's dependencies or complete inspector
// on the way to the cache, serving a hit in shadow mode, or spawning without the readiness fence.
test("a shadowed check reports miss then match and runs both times", async () => {
  const outcomes: ShadowOutcome[] = [];
  const shadowed = harness(shadow(outcomes));
  const first = await check(shadowed);
  expect(outcomes).toEqual(["miss"]);
  const second = await check(shadowed);
  expect(outcomes).toEqual(["miss", "match"]);
  for (const run of [first, second]) {
    expect(run.events).toEqual(["inspect", "unready", "spawn"]);
    expect(run.result).toMatchObject({ ok: true, result: { rc: 0, timedOut: false } });
    expect(run.output).toEqual(["log\n", "pass\n"]);
  }
  expect(shadowed.runtime.isReady()).toBe(false);
});

// Kills: keying a lease's check on anything but the workspace files present when it runs.
test("a changed workspace file is a miss", async () => {
  const outcomes: ShadowOutcome[] = [];
  const shadowed = harness(shadow(outcomes));
  await check(shadowed);
  shadowed.controls.tree = [{ ...source, sha256: "c".repeat(64) }];
  await check(shadowed);
  expect(outcomes).toEqual(["miss", "miss"]);
});

// Kills: dropping the lease's scope, so one client's check is compared with another client's.
test("leases of two scopes sharing one cache never match", async () => {
  const outcomes: ShadowOutcome[] = [];
  const cache = new CheckResultCache({ maxEntries: 8, maxBytes: 1 << 16 });
  await check(harness(shadow(outcomes, cache, "client-a")));
  await check(harness(shadow(outcomes, cache, "client-b")));
  expect(outcomes).toEqual(["miss", "miss"]);
  await check(harness(shadow(outcomes, cache, "client-a")));
  expect(outcomes).toEqual(["miss", "miss", "match"]);
});

// Kills: consulting the cache for a kind whose effect is more than its result.
test.each(["build", "eval"] as const)("a %s lease never consults the cache", async (kind) => {
  const outcomes: ShadowOutcome[] = [];
  const cache = new CheckResultCache({ maxEntries: 8, maxBytes: 1 << 16 });
  const other = harness(shadow(outcomes, cache), kind);
  for (const run of [await check(other), await check(other)]) {
    expect(run.events).toEqual(["unready", "spawn"]);
  }
  expect(outcomes).toEqual([]);
  expect(cache.size).toBe(0);
});

// Kills: inspecting outside the lease's serialised operation, where a sync could change the tree
// between the digest and the check.
test("no other operation runs on the lease while a shadowed check inspects it", async () => {
  const outcomes: ShadowOutcome[] = [];
  const shadowed = harness(shadow(outcomes));
  const { runtime, events, controls } = shadowed;
  await sync(runtime);
  events.length = 0;
  const entered = Promise.withResolvers<undefined>();
  const hold = Promise.withResolvers<undefined>();
  controls.beforeInspect = async (): Promise<void> => {
    entered.resolve(undefined);
    await hold.promise;
  };
  const running = exec(runtime);
  await Promise.race([entered.promise, running]);
  expect(events).toEqual(["inspect"]);
  const busy = { ok: false, error: { code: "unavailable" } };
  expect(await runtime.syncPlan([])).toMatchObject(busy);
  expect(await exec(runtime)).toMatchObject(busy);
  hold.resolve(undefined);
  expect(await running).toMatchObject({ ok: true });
  expect(outcomes).toEqual(["miss"]);
});
