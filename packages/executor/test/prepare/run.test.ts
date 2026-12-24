import type { FillOutcome } from "@cell/executor";

import { PrepareInputError, runPrepare } from "@cell/executor";
import { expect, test } from "bun:test";

import { inputs, lockfile, memberPaths } from "./fixture.js";
import { built, FakePreparer, scenario, stored } from "./run-fakes.js";

const execErrors = {
  preempted: { code: "preempted", sshExit: 69, message: "Lease preempted" },
  lease_invalid: { code: "lease_invalid", sshExit: 65, message: "Invalid lease" },
} as const;
const check = `checkEntry:fast:${stored.manifestSha256}`;
const unavailable = { ok: false, error: { code: "unavailable", sshExit: 69 } } as const;

// Kills: treating a verified warm entry as a miss, or not touching and registering a warm view.
test("a verified warm entry is exposed and recorded without fetching", async () => {
  const { calls, preparer, ctx, store, tuple, views } = scenario();
  store.recordEntry(tuple, stored, 0);
  calls.length = 0;
  expect(await runPrepare({ ...ctx, prepareNetwork: "none" })).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: true },
  });
  expect(calls).toEqual(["readInputs", check, "expose", "touch", "setView"]);
  expect(preparer.exposed).toEqual([views]);
  expect(store.views.get(ctx.leaseId)).toEqual({ ...tuple, members: memberPaths });
});

// Kills: filling before suspend, publishing after exposure, or reporting a fetch as a hit.
test("a permitted miss suspends, fills, records, exposes and registers the view in order", async () => {
  const { calls, preparer, ctx, store, tuple, views } = scenario();
  expect(await runPrepare(ctx)).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: false },
  });
  expect(calls).toEqual(["readInputs", "suspend", "fill", "recordEntry", "expose", "setView"]);
  expect(preparer.exposed).toEqual([views]);
  expect(preparer.validated[0]?.lockfile).toEqual(lockfile);
  expect(store.views.get(ctx.leaseId)).toEqual({ ...tuple, members: memberPaths });
});

// Kills: exposing a warm view without the manifest digest the store recorded for its entry.
test("a warm hit exposes the view with the manifest digest the store recorded", async () => {
  const { preparer, ctx, store, tuple, views } = scenario();
  const recorded = { ...stored, manifestSha256: "d".repeat(64) };
  store.recordEntry(tuple, recorded, 0);
  await runPrepare({ ...ctx, prepareNetwork: "none" });
  expect(preparer.exposed).toEqual([{ ...views, manifestSha256: recorded.manifestSha256 }]);
});

// Kills: exposing a filled view without the manifest digest the fill recorded.
test("a fill exposes the view with the manifest digest it recorded", async () => {
  const { preparer, ctx, store, tuple, views } = scenario();
  preparer.outcome = { ...built, manifestSha256: "f".repeat(64) };
  await runPrepare(ctx);
  expect(store.entry(tuple)).toEqual({ ...stored, manifestSha256: "f".repeat(64) });
  expect(preparer.exposed).toEqual([{ ...views, manifestSha256: "f".repeat(64) }]);
});

const disabled = [
  { prepareNetwork: "none", fetchPermitted: true, kind: "check" },
  { prepareNetwork: "registry", fetchPermitted: false, kind: "check" },
  { prepareNetwork: "registry", fetchPermitted: true, kind: "eval" },
] as const;

// Kills: ignoring the class network, node fetch permission, or check/build-only restriction.
test.each(disabled)(
  "a cold $kind prepare with $prepareNetwork and registry configured=$fetchPermitted does not suspend",
  async ({ fetchPermitted, ...overrides }) => {
    const { calls, ctx, preparer, store } = scenario();
    preparer.fetchPermitted = fetchPermitted;
    expect(await runPrepare({ ...ctx, ...overrides })).toMatchObject(unavailable);
    expect(calls).toEqual(["readInputs"]);
    expect(store.failures.size).toBe(0);
  },
);

// Kills: suppressing prepare for build or treating node-side unavailability as a failed build.
test("build may fetch and an unavailable fill restores the previous views without quarantine", async () => {
  const { calls, ctx, preparer, store, views } = scenario();
  preparer.views = views;
  preparer.outcome = { ok: false, reason: "unavailable", detail: "could not start" };
  expect(await runPrepare({ ...ctx, kind: "build" })).toMatchObject(unavailable);
  expect(calls).toEqual(["readInputs", "suspend", "fill", "expose"]);
  expect(preparer.exposed).toEqual([views]);
  expect(store.failures.size).toBe(0);
});

// Kills: reporting a dependency cache quota breach as unavailable, or quarantining it as a failed build.
test("a fill over a dependency cache cap returns quota and restores views without quarantine", async () => {
  const { calls, ctx, preparer, store, views } = scenario();
  preparer.views = views;
  preparer.outcome = { ok: false, reason: "quota", detail: "Dependency tree exceeds the fill cap" };
  expect(await runPrepare(ctx)).toEqual({
    ok: false,
    error: { code: "quota", sshExit: 65, message: "Dependency tree exceeds the cache quota" },
  });
  expect(calls).toEqual(["readInputs", "suspend", "fill", "expose"]);
  expect(preparer.exposed).toEqual([views]);
  expect(store.failures.size).toBe(0);
});

// Kills: leaving the lease suspended after a thrown fill or skipping exposure of a different warm view.
test("a thrown fill restores mounted views and a subsequent warm prepare exposes its views", async () => {
  const { calls, ctx, preparer, retired, store, tuple, views } = scenario();
  const previous = { ...views, cacheKey: "d".repeat(64) };
  await preparer.expose(previous);
  calls.length = 0;
  let mounted = preparer.currentViews();
  preparer.onFill = (): Promise<FillOutcome> => {
    mounted = preparer.currentViews();
    return Promise.reject(new Error("unexpected fill failure"));
  };
  expect(await runPrepare(ctx)).toMatchObject(unavailable);
  expect(mounted).toBeNull();
  expect(calls).toEqual(["readInputs", "suspend", "fill", "expose"]);
  expect(preparer.currentViews()).toEqual(previous);
  expect(store.failures.size).toBe(0);
  expect(retired).toEqual([]);

  store.recordEntry(tuple, stored, 0);
  calls.length = 0;
  expect(await runPrepare(ctx)).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: true },
  });
  expect(calls).toEqual(["readInputs", check, "expose", "touch", "setView"]);
  expect(preparer.exposed).toEqual([previous, previous, views]);
});

// Kills: treating a generic restoration failure as safe or trusting cached views while suspended.
test("an unproven restore retires the slot and never reports the suspended views as exposed", async () => {
  const { calls, ctx, preparer, retired, store, views } = scenario();
  await preparer.expose(views);
  calls.length = 0;
  preparer.onFill = (): Promise<FillOutcome> =>
    Promise.reject(new Error("unexpected fill failure"));
  preparer.onExpose = (): never => {
    throw new Error("unexpected restore failure");
  };
  expect(await runPrepare(ctx)).toMatchObject(unavailable);
  expect(calls).toEqual(["readInputs", "suspend", "fill", "expose"]);
  expect(retired).toHaveLength(1);
  expect(preparer.currentViews()).toBeNull();
  expect(store.failures.size).toBe(0);
});

// Kills: treating the last mounted views as still exposed after suspension.
test("a warm hit re-exposes identical views when suspension removed them", async () => {
  const { calls, ctx, preparer, store, tuple, views } = scenario();
  await preparer.expose(views);
  await preparer.suspend();
  store.recordEntry(tuple, stored, 0);
  calls.length = 0;
  expect(await runPrepare(ctx)).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: true },
  });
  expect(calls).toEqual(["readInputs", check, "expose", "touch", "setView"]);
  expect(preparer.exposed).toEqual([views, views]);
});

// Kills: restoring a lease container while cleanup of the fetch unit cannot be proven.
test("a fill that reports an unproven fetch unit retires without exposing", async () => {
  const { calls, ctx, preparer, retired, store } = scenario();
  preparer.onFill = (): Promise<FillOutcome> =>
    Promise.reject(new Error("slot must be retired: fetch not removed"));
  expect(await runPrepare(ctx)).toMatchObject(unavailable);
  expect(calls).toEqual(["readInputs", "suspend", "fill"]);
  expect(retired).toHaveLength(1);
  expect(store.failures.size).toBe(0);
});

// Kills: restoring views when fill throws after lease termination or discarding the abort reason.
test("a thrown fill on an aborted lease does not restore views", async () => {
  const { calls, ctx, controller, preparer, retired, store, views } = scenario();
  preparer.views = views;
  preparer.onFill = (): Promise<FillOutcome> => {
    controller.abort("preempted");
    return Promise.reject(new Error("fetch stopped"));
  };
  expect(await runPrepare(ctx)).toEqual({ ok: false, error: execErrors.preempted });
  expect(calls).toEqual(["readInputs", "suspend", "fill"]);
  expect(retired).toEqual([]);
  expect(store.failures.size).toBe(0);
});

// Kills: requiring a live lease before recording a tree already published by fill.
test("a successful fill is recorded even when the lease ends before exposure", async () => {
  const { calls, ctx, controller, lease, preparer, store, tuple } = scenario();
  preparer.onFill = (): Promise<FillOutcome> => {
    lease.error = execErrors.lease_invalid;
    controller.abort(lease.error.code);
    return Promise.resolve(built);
  };
  expect(await runPrepare(ctx)).toEqual({ ok: false, error: execErrors.lease_invalid });
  expect(calls).toEqual(["readInputs", "suspend", "fill", "recordEntry"]);
  expect(store.entry(tuple)).toMatchObject({ manifestSha256: built.manifestSha256 });
  expect(store.views.has(ctx.leaseId)).toBe(false);
});

// Kills: skipping restoration, wrong duration or boundary, and quarantining by key rather than tuple.
test("failed builds restore previous views and quarantine only their tuple for 600 seconds", async () => {
  const { calls, clock, ctx, preparer, store, tuple, views } = scenario();
  const previous = { ...views, cacheKey: "d".repeat(64) };
  preparer.views = previous;
  preparer.onFill = (): Promise<FillOutcome> => {
    clock.now = 1020;
    return Promise.resolve({ ok: false, reason: "build_failed", detail: "install failed" });
  };
  expect(await runPrepare(ctx)).toMatchObject(unavailable);
  expect(calls).toEqual(["readInputs", "suspend", "fill", "quarantine", "expose"]);
  expect(preparer.exposed).toEqual([previous]);
  expect(store.quarantinedUntil(tuple, clock.now)).toBe(1620);
  preparer.onFill = (): Promise<FillOutcome> => Promise.resolve(built);

  calls.length = 0;
  clock.now = 1619;
  expect(await runPrepare(ctx)).toMatchObject(unavailable);
  expect(calls).toEqual(["readInputs"]);
  expect(await runPrepare({ ...ctx, client: "client-b" })).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: false },
  });
  expect(await runPrepare({ ...ctx, namespace: "e".repeat(64) })).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: false },
  });

  clock.now = 1620;
  expect(await runPrepare(ctx)).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: false },
  });
  expect(calls.filter((call) => call === "fill")).toHaveLength(3);
});

// Kills: quarantining aborted fills, masking the lease error, or recreating a terminated lease.
test.each([execErrors.preempted, execErrors.lease_invalid])(
  "an aborted fill returns $code without quarantine or exposure",
  async (error) => {
    const { calls, ctx, controller, lease, preparer, store } = scenario();
    preparer.onFill = (signal): Promise<FillOutcome> => {
      expect(signal).toBe(controller.signal);
      lease.error = error;
      controller.abort(error.code);
      return Promise.resolve({ ok: false, reason: "aborted", detail: "lease ended" });
    };
    expect(await runPrepare(ctx)).toEqual({ ok: false, error });
    expect(calls).toEqual(["readInputs", "suspend", "fill"]);
    expect(store.failures.size).toBe(0);
  },
);

// Kills: quarantining a corrupt entry, discarding it under the shared lock, or failing to refill.
test("corrupt entries are rechecked exclusively and discarded before refilling", async () => {
  const { calls, ctx, preparer, store, tuple } = scenario();
  preparer.check = "corrupt";
  store.recordEntry(tuple, stored, 0);
  calls.length = 0;
  expect(await runPrepare(ctx)).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: false },
  });
  expect(calls).toEqual([
    "readInputs",
    check,
    check,
    "discard",
    "removeEntry",
    "suspend",
    "fill",
    "recordEntry",
    "expose",
    "setView",
  ]);
  expect(store.failures.size).toBe(0);
});

// Kills: missing the recheck under contention, stale quarantine snapshots, or reporting waiter hits as misses.
test.each([{ succeeds: true }, { succeeds: false }])(
  "two concurrent prepares run one fill when the first succeeds=$succeeds",
  async ({ succeeds }) => {
    const { calls, ctx, preparer, tuple } = scenario();
    const fill = Promise.withResolvers<FillOutcome>();
    const entered = Promise.withResolvers<undefined>();
    preparer.onFill = (): Promise<FillOutcome> => {
      entered.resolve(undefined);
      return fill.promise;
    };
    const waiter = new FakePreparer(calls);
    const first = runPrepare(ctx);
    await entered.promise;
    const second = runPrepare({ ...ctx, preparer: waiter, leaseId: "lease-b" });
    await Promise.resolve();
    fill.resolve(
      succeeds ? built : { ok: false, reason: "build_failed", detail: "install failed" },
    );
    if (succeeds) {
      expect(await first).toEqual({ ok: true, reply: { cacheKey: tuple.cacheKey, hit: false } });
      expect(await second).toEqual({ ok: true, reply: { cacheKey: tuple.cacheKey, hit: true } });
    } else {
      expect(await first).toMatchObject(unavailable);
      expect(await second).toMatchObject(unavailable);
    }
    expect(calls.filter((call) => call === "fill")).toHaveLength(1);
  },
);

// Kills: remounting existing views just because the member list objects are not identical.
test("a hit with equal views does not expose again", async () => {
  const { calls, ctx, preparer, store, tuple, views } = scenario();
  preparer.views = { ...views, members: [...views.members].reverse() };
  store.recordEntry(tuple, stored, 0);
  calls.length = 0;
  expect(await runPrepare(ctx)).toEqual({
    ok: true,
    reply: { cacheKey: tuple.cacheKey, hit: true },
  });
  expect(calls).toEqual(["readInputs", check, "touch", "setView"]);
});

// Kills: leaving a terminated prepare pending on a tuple held by another lease.
test("a lease preempted while waiting returns before the other lease releases its lock", async () => {
  const { calls, ctx, controller, lease, tuple } = scenario();
  const release = await ctx.locks.exclusive(tuple, new AbortController().signal);
  const waiting = runPrepare(ctx);
  await Promise.resolve();
  lease.error = execErrors.preempted;
  controller.abort("preempted");
  expect(await waiting).toEqual({ ok: false, error: execErrors.preempted });
  expect(calls).toEqual(["readInputs"]);
  release();
  const next = await ctx.locks.exclusive(tuple, new AbortController().signal);
  next();
});

// Kills: reusing views with a different namespace, member set, or cache key.
test.each(["namespace", "members", "cacheKey"])(
  "a warm hit does not hide a mismatch in view %s",
  async (field) => {
    const { ctx, preparer, store, tuple, views } = scenario();
    preparer.views =
      field === "namespace"
        ? { ...views, namespace: "e".repeat(64) }
        : field === "members"
          ? { ...views, members: views.members.slice(1) }
          : { ...views, cacheKey: "d".repeat(64) };
    store.recordEntry(tuple, stored, 0);
    expect(await runPrepare(ctx)).toEqual({
      ok: true,
      reply: { cacheKey: tuple.cacheKey, hit: true },
    });
    expect(preparer.exposed).toEqual([views]);
  },
);

// Kills: entering the hit path after the lease ends during the shared cache check.
test("termination during the shared check prevents any exposure or fill", async () => {
  const { calls, ctx, controller, lease, preparer, store, tuple } = scenario();
  store.recordEntry(tuple, stored, 0);
  calls.length = 0;
  preparer.onCheckEntry = (): void => {
    lease.error = execErrors.preempted;
    controller.abort(lease.error.code);
  };
  expect(await runPrepare(ctx)).toEqual({ ok: false, error: execErrors.preempted });
  expect(calls).toEqual(["readInputs", check]);
});

// Kills: suspending the lease and attempting a refill after termination during discard.
test("termination during discard permits bookkeeping but stops the refill", async () => {
  const { calls, ctx, controller, lease, preparer, store, tuple } = scenario();
  store.recordEntry(tuple, stored, 0);
  calls.length = 0;
  preparer.check = "corrupt";
  preparer.onDiscard = (): void => {
    lease.error = execErrors.lease_invalid;
    controller.abort(lease.error.code);
  };
  expect(await runPrepare(ctx)).toEqual({ ok: false, error: execErrors.lease_invalid });
  expect(calls).toEqual(["readInputs", check, check, "discard", "removeEntry"]);
  expect(store.entry(tuple)).toBeUndefined();
});

// Kills: running input policy or any cache operation after termination during readInputs.
test("termination during input collection prevents input validation and cache work", async () => {
  const { calls, ctx, controller, lease, preparer } = scenario();
  preparer.dependencyInputs = {
    ...inputs,
    get lockfile(): typeof lockfile {
      calls.push("inspectLockfile");
      return lockfile;
    },
  };
  preparer.onReadInputs = (): void => {
    lease.error = execErrors.preempted;
    controller.abort(lease.error.code);
  };
  expect(await runPrepare(ctx)).toEqual({ ok: false, error: execErrors.preempted });
  expect(calls).toEqual(["readInputs"]);
});

// Kills: losing a retirement-required error from suspend or exposure, or reporting success anyway.
test.each(["suspend", "expose"])("an unproven %s retires the slot", async (stage) => {
  const { calls, ctx, preparer, retired, store } = scenario();
  const fail = (): never => {
    throw new Error(
      stage === "expose" ? "slot must be retired" : "slot must be retired: not proven",
    );
  };
  if (stage === "expose") preparer.onExpose = fail;
  else preparer.onSuspend = fail;
  expect(await runPrepare(ctx)).toMatchObject(unavailable);
  expect(retired).toHaveLength(1);
  expect(calls).not.toContain("setView");
  if (stage === "suspend") expect(calls).not.toContain("fill");
  expect(store.failures.size).toBe(0);
});

// Kills: checking lease state only before exposure and returning ok after the lease ends.
test.each([{ warm: true }, { warm: false }])(
  "lease termination during exposure prevents success, even on warm=$warm",
  async ({ warm }) => {
    const { ctx, lease, preparer, store, tuple } = scenario();
    if (warm) store.recordEntry(tuple, stored, 0);
    preparer.onExpose = (): void => {
      lease.error = execErrors.lease_invalid;
    };
    expect(await runPrepare(ctx)).toEqual({ ok: false, error: execErrors.lease_invalid });
    expect(store.views.has(ctx.leaseId)).toBe(false);
  },
);

// Kills: starting a fetch after the lease ends while suspension is pending.
test("termination during suspend prevents a fetch from starting", async () => {
  const { calls, ctx, lease, preparer, store } = scenario();
  preparer.onSuspend = (): void => {
    lease.error = execErrors.preempted;
  };
  expect(await runPrepare(ctx)).toEqual({ ok: false, error: execErrors.preempted });
  expect(calls).toEqual(["readInputs", "suspend"]);
  expect(store.failures.size).toBe(0);
});

// Kills: skipping lockfile or root policy, or mapping client input refusal to a failed build.
test.each([{ wrongDigest: true }, { wrongDigest: false }])(
  "input validation fails closed before cache work with wrong digest=$wrongDigest",
  async ({ wrongDigest }) => {
    const { calls, ctx, preparer, store } = scenario();
    if (!wrongDigest) preparer.dependencyInputs = { ...inputs, rootManifest: null };
    expect(
      await runPrepare({
        ...ctx,
        lockfileDigest: wrongDigest ? "0".repeat(64) : ctx.lockfileDigest,
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "reject", sshExit: 65 },
    });
    expect(calls).toEqual(["readInputs"]);
    expect(store.failures.size).toBe(0);
  },
);

// Kills: attempting an unimplemented prepare instead of returning unavailable.
test("a unit without a dependency preparer cannot serve prepare", async () => {
  const { ctx, calls } = scenario();
  expect(await runPrepare({ ...ctx, preparer: undefined })).toMatchObject(unavailable);
  expect(calls).toEqual([]);
});

// Kills: retiring the slot when exposure after a cold fill rejects sandbox-changed inputs.
test("an input rejection while exposing a fresh fill is a reject and does not retire the slot", async () => {
  const { calls, ctx, preparer, retired, store, tuple } = scenario();
  preparer.onExpose = (): never => {
    throw new PrepareInputError("dependency view target changed");
  };
  expect(await runPrepare(ctx)).toMatchObject({
    ok: false,
    error: { code: "reject", message: "dependency view target changed" },
  });
  expect(calls).toEqual(["readInputs", "suspend", "fill", "recordEntry", "expose"]);
  expect(retired).toEqual([]);
  expect(store.entry(tuple)).toBeDefined();
});
