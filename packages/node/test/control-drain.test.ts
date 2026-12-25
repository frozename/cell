import { expect, test } from "bun:test";

import type { AdmissionCatalogue, ControlPlaneDependencies } from "../src/index.js";

import { catalogue, selectedClass } from "./admission-fixtures.js";
import {
  acquire,
  acquireInput,
  data,
  internal,
  operator,
  setup,
  stream,
} from "./control-fixtures.js";

// Kills: not waking queued requests, issuing grants during drain, ending an active lease on drain,
// or publishing one refusal event per refused attempt.
test("drain immediately refuses queued and new requests without preempting active leases", async () => {
  await using f = setup();
  const first = await acquire(f);
  const tail = await stream(f);
  const queued = f.plane.acquire(f.auth({ ...acquireInput, waitMs: 100 }));
  await Bun.sleep(0);
  expect(f.scheduler.callbacks).toHaveLength(1);
  expect(data(await f.plane.drain({ bearer: operator, input: { draining: true } }))).toEqual({
    draining: true,
  });
  const refusal = data(await queued);
  expect(refusal.ok ? "granted" : refusal.reason).toBe("Draining");
  expect(f.scheduler.time).toBe(0);
  expect(data(await f.plane.acquire(f.auth(acquireInput)))).toMatchObject({
    ok: false,
    reason: "Draining",
  });
  expect(data(await f.plane.offer(f.auth({})))).toMatchObject({ draining: true });
  expect(data(await f.plane.list(f.auth({})))).toMatchObject([
    { leaseId: first.leaseId, state: "active" },
  ]);
  expect(f.terminated).toEqual([]);
  expect((await tail.next()).value).toMatchObject({
    data: { type: "refuse", reason: "Draining" },
  });
  data(await f.plane.drain({ bearer: operator, input: { draining: false } }));
  data(await f.plane.release(f.auth({ leaseId: first.leaseId })));
  expect((await tail.next()).value).toMatchObject({
    data: { type: "release", leaseId: first.leaseId },
  });
  expect((await acquire(f)).leaseId).not.toBe(first.leaseId);
  await tail.return?.();
});

// Kills: advertising reserved policies, using raw kinds instead of deriving them, ignoring initial drain, or returning an invalid offer.
test("offer derives the eligible catalogue and validates host facts", async () => {
  await using f = setup(({ deps }) => {
    deps.initialDraining = true;
    deps.admission.catalogue = (): AdmissionCatalogue => ({
      ...catalogue(),
      classes: [
        selectedClass,
        {
          ...selectedClass,
          id: "service",
          kind: "service",
          network: { runtime: "lease-private", prepare: "none" },
        },
        { ...selectedClass, id: "brokered", network: { runtime: "brokered", prepare: "none" } },
      ],
    });
  });
  expect(data(await f.plane.offer(f.auth({})))).toMatchObject({
    node: "sample-node",
    draining: true,
    kinds: ["check"],
    classes: [selectedClass],
  });
  const report = f.deps.hostReport();
  f.deps.hostReport = (): ReturnType<ControlPlaneDependencies["hostReport"]> => ({
    ...report,
    cpuCount: 0,
  });
  expect(await f.plane.offer(f.auth({}))).toEqual(internal);
});

// Kills: advertising a class that lists a flavour its kind may not run on, or failing the whole offer on it instead of leaving it out as acquire refuses it.
test("offer omits a class whose flavours exceed its kind and keeps the rest", async () => {
  await using f = setup(({ deps }) => {
    deps.admission.catalogue = (): AdmissionCatalogue => ({
      ...catalogue(),
      classes: [
        selectedClass,
        {
          ...selectedClass,
          id: "terminal",
          kind: "terminal",
          flavours: ["linux-container", "darwin-native"],
        },
      ],
    });
  });
  expect(await f.plane.offer(f.auth({}))).toMatchObject({
    ok: true,
    data: { kinds: ["check"], classes: [selectedClass] },
  });
  const terminal = { ...acquireInput, kind: "terminal", class: "terminal", preemptible: false };
  expect(data(await f.plane.acquire(f.auth(terminal)))).toMatchObject({
    ok: false,
    reason: "KindNotOffered",
  });
});

// Kills: forgetting that a queued request was present when a drain is immediately followed by undrain.
test("an immediate undrain does not revive a request queued when drain began", async () => {
  let load1 = 2;
  await using f = setup(({ deps }) => {
    deps.admission.gateInputs = (): unknown => ({
      load1,
      hostMemoryAvailableGiB: 10,
      swapPct: 0,
      guardBand: "open",
    });
  });
  const queued = f.plane.acquire(f.auth({ ...acquireInput, waitMs: 100 }));
  await Bun.sleep(0);
  expect(f.scheduler.callbacks).toHaveLength(1);
  load1 = 0;
  const set = (draining: boolean): ReturnType<typeof f.plane.drain> =>
    f.plane.drain({ bearer: operator, input: { draining } });
  await Promise.all([set(true), set(false)]);
  const refusal = data(await queued);
  expect(refusal.ok ? "granted" : refusal.reason).toBe("Draining");
  expect((await acquire(f)).ok).toBe(true);
});
