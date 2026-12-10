import type { AdmissionGateInputs } from "@cell/contract";

import { expect, test } from "bun:test";

import type { AdmissionCatalogue } from "../src/index.js";

import { catalogue, selectedClass } from "./admission-fixtures.js";
import { acquire, acquireInput, data, type fixture, operator, setup } from "./control-fixtures.js";

// Kills: sourcing offer usage or per-client quota from embedder counters instead of durable leases.
test("offer reports live pool reservations and quota is counted per client", async () => {
  let nextSlot = 0;
  await using f = setup(({ deps }) => {
    deps.admission.poolTotals = { memGiB: 10, cpuQuotaPct: 100, slots: 3 };
    deps.admission.selectSlot = (): string => `slot-${String(nextSlot++)}`;
  });
  const one = await acquire(f);
  expect(data(await f.plane.offer(f.auth({}))).pool).toEqual({
    memGiB: 10,
    usedGiB: 1,
    cpuQuotaPct: 100,
    slots: { total: 3, used: 1 },
  });
  expect(data(await f.plane.acquire(f.auth(acquireInput)))).toMatchObject({
    ok: false,
    reason: "ClientQuotaExceeded",
  });
  const two = await acquire(f, { ...acquireInput, client: "other", ttlS: 1 });
  expect(data(await f.plane.offer(f.auth({}))).pool).toMatchObject({
    usedGiB: 2,
    slots: { used: 2 },
  });
  f.state.now = two.expiresAt;
  expect(data(await f.plane.offer(f.auth({}))).pool).toMatchObject({
    usedGiB: 1,
    slots: { used: 1 },
  });
  data(await f.plane.release(f.auth({ leaseId: one.leaseId })));
  expect(data(await f.plane.offer(f.auth({}))).pool).toMatchObject({
    usedGiB: 0,
    slots: { used: 0 },
  });
});

// Kills: not applying store-derived CPU at the admission gate before evaluating later host gates.
test("durable CPU saturation takes precedence over a later host refusal", async () => {
  let load1 = 0;
  await using f = setup(({ deps }) => {
    deps.admission.poolTotals = { memGiB: 10, cpuQuotaPct: 100, slots: 2 };
    deps.admission.catalogue = (): AdmissionCatalogue => ({
      ...catalogue(),
      classes: [{ ...selectedClass, limits: { ...selectedClass.limits, cpuPct: 60 } }],
    });
    deps.admission.gateInputs = (): AdmissionGateInputs => ({
      load1,
      hostMemoryAvailableGiB: 10,
      swapPct: 0,
      guardBand: "open",
    });
  });
  await acquire(f);
  load1 = 10;
  const input = { ...acquireInput, client: "other" };
  expect(data(await f.plane.acquire(f.auth(input, { client: "other" })))).toMatchObject({
    ok: false,
    reason: "CpuQuotaExhausted",
  });
});

function queueOnLoad(load: () => number): (config: ReturnType<typeof fixture>) => void {
  return ({ deps }) => {
    deps.admission.gateInputs = (): AdmissionGateInputs => ({
      load1: load(),
      hostMemoryAvailableGiB: 10,
      swapPct: 0,
      guardBand: "open",
    });
  };
}

const waiting = { ...acquireInput, waitMs: 1000 };

// Kills: omitting the public wake or failing to wake admission from sweep.
test.each(["wake", "sweep"] as const)("%s rechecks a queued acquire", async (method) => {
  let load = 2;
  await using f = setup(queueOnLoad(() => load));
  const pending = f.plane.acquire(f.auth(waiting));
  try {
    await Bun.sleep(0);
    expect(f.scheduler.callbacks).toHaveLength(1);
    load = 0;
    await f.plane[method]();
    expect(await Promise.race([pending, Bun.sleep(0).then(() => "still waiting")])).toMatchObject({
      ok: true,
      data: { ok: true },
    });
  } finally {
    f.scheduler.advance(waiting.waitMs);
  }
});

// Kills: waiting out the full deadline on the default scheduler instead of polling within it.
test("default admission polling observes a gate clearing without wake", async () => {
  const entered = Promise.withResolvers<undefined>();
  let load = 2;
  await using f = setup((config) => {
    delete config.deps.admission.scheduler;
    config.deps.pollMs = 5;
    queueOnLoad(() => {
      entered.resolve(undefined);
      return load;
    })(config);
  });
  const pending = f.plane.acquire(f.auth(waiting));
  await entered.promise;
  load = 0;
  expect(await pending).toMatchObject({ ok: true, data: { ok: true } });
});

// Kills: checking draining before enabled or overwriting a queued SandboxDisabled with a later Draining.
test.each([false, true])(
  "a queued disable is not masked by drain (re-enabled=%s)",
  async (reenabled) => {
    let enabled = true;
    await using f = setup((config) => {
      queueOnLoad(() => 2)(config);
      config.deps.admission.catalogue = (): AdmissionCatalogue => ({ ...catalogue(), enabled });
    });
    const pending = f.plane.acquire(f.auth(waiting));
    try {
      await Bun.sleep(0);
      expect(f.scheduler.callbacks).toHaveLength(1);
      const flush = f.scheduler.wake.bind(f.scheduler);
      f.scheduler.wake = (): void => {
        // Hold the queue until both catalogue changes have been observed.
      };
      enabled = false;
      if (reenabled) f.plane.wake();
      enabled = reenabled;
      data(await f.plane.drain({ bearer: operator, input: { draining: true } }));
      flush();
      expect(data(await pending)).toMatchObject({ ok: false, reason: "SandboxDisabled" });
    } finally {
      f.scheduler.advance(waiting.waitMs);
    }
  },
);

// Kills: treating disable as a measurement change that can be forgotten before a waiter resumes.
test("wake refuses a queued acquire when the catalogue becomes disabled", async () => {
  let enabled = true;
  await using f = setup((config) => {
    queueOnLoad(() => 2)(config);
    config.deps.admission.catalogue = (): AdmissionCatalogue => ({ ...catalogue(), enabled });
  });
  const pending = f.plane.acquire(f.auth(waiting));
  try {
    await Bun.sleep(0);
    expect(f.scheduler.callbacks).toHaveLength(1);
    enabled = false;
    f.plane.wake();
    enabled = true;
    expect(await Promise.race([pending, Bun.sleep(0).then(() => "still waiting")])).toMatchObject({
      ok: true,
      data: { ok: false, reason: "SandboxDisabled" },
    });
  } finally {
    f.scheduler.advance(waiting.waitMs);
  }
});
