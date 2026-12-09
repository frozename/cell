import { expect, test } from "bun:test";

import { eligibility } from "../src/admission.js";
import { catalogue, request, selectedClass, setup } from "./admission-fixtures.js";

// Kills: changing eligibility precedence, allowing reserved kinds or skipping flavour, OS or Bun filtering.
test("eligibility refuses in contract order", () => {
  const c = catalogue();
  expect(eligibility(request, { ...c, enabled: false, draining: true, classes: [] })).toEqual({
    reason: "SandboxDisabled",
  });
  expect(eligibility(request, { ...c, draining: true, classes: [] })).toEqual({
    reason: "Draining",
  });
  expect(
    eligibility(
      { ...request, kind: "agent" },
      { ...c, classes: [{ ...selectedClass, kind: "agent" }] },
    ),
  ).toEqual({
    reason: "KindNotOffered",
  });
  expect(eligibility(request, { ...c, classes: [] })).toEqual({ reason: "KindNotOffered" });
  expect(eligibility({ ...request, class: "missing" }, c)).toEqual({ reason: "ClassUnknown" });
  expect(
    eligibility(request, {
      ...c,
      classes: [{ ...selectedClass, network: { runtime: "open", prepare: "none" } }],
    }),
  ).toEqual({ reason: "KindNotOffered" });
  expect(eligibility({ ...request, flavour: "darwin-native" }, c)).toEqual({
    reason: "FlavourUnavailable",
  });
  expect(eligibility({ ...request, requirements: { os: "darwin" } }, c)).toEqual({
    reason: "FlavourUnavailable",
  });
  expect(eligibility({ ...request, requirements: { bun: "1.0.0" } }, c)).toEqual({
    reason: "ToolchainMissing",
  });
});

// Kills: retaining stale measurements, omitting the TTL clamp or failing to commit a grant.
test("queued acquire rechecks measurements and grants before deadline", async () => {
  const { queue, state, scheduler } = setup();
  const pending = queue.acquire(request);
  expect(state.calls).toBe(1);
  state.load = 0;
  scheduler.time = 5;
  scheduler.wake();
  const result = await pending;
  expect(result).toMatchObject({ ttlS: 60, effectivePriority: 2 });
  expect(state.calls).toBe(2);
  expect(state.commits).toBe(1);
});

// Kills: failing to re-evaluate at the deadline or queueing an immediate acquire.
test("deadline and zero wait report the first current failure", async () => {
  const { queue, state, scheduler } = setup();
  expect(await queue.acquire({ ...request, waitMs: 0 })).toEqual({ reason: "LoadHigh" });
  const pending = queue.acquire(request);
  state.invalid = true;
  scheduler.advance(10);
  expect(await pending).toEqual({ reason: "HostMemoryHeadroomLow" });
  state.throws = true;
  expect(await queue.acquire({ ...request, waitMs: 0 })).toEqual({
    reason: "HostMemoryHeadroomLow",
  });
});

// Kills: granting a lower-priority request while a higher-priority request is pending.
test("pending priority blocks lower priority", async () => {
  const { queue, state, scheduler } = setup();
  const high = queue.acquire({ ...request, priority: 3 });
  state.load = 0;
  expect(await queue.acquire({ ...request, priority: 1, waitMs: 0 })).toEqual({
    reason: "ConcurrencyCap",
  });
  scheduler.wake();
  expect(await high).toMatchObject({ ttlS: 60 });
});

// Kills: leaving queued acquires pending after disabling or draining.
test("disabled and draining refuse queued requests", async () => {
  const { queue, state, scheduler } = setup();
  const first = queue.acquire(request);
  state.catalogue.enabled = false;
  state.catalogue.draining = true;
  scheduler.wake();
  expect(await first).toEqual({ reason: "SandboxDisabled" });
  state.catalogue.enabled = true;
  state.catalogue.draining = false;
  const second = queue.acquire(request);
  state.catalogue.draining = true;
  scheduler.wake();
  expect(await second).toEqual({ reason: "Draining" });
});

// Kills: committing when the gate opens at the deadline rather than before it.
test("all-clear at the deadline does not commit", async () => {
  const { queue, state, scheduler } = setup();
  const pending = queue.acquire(request);
  state.load = 0;
  scheduler.advance(request.waitMs);
  expect(await pending).toEqual({ kind: "failed", failure: "deadline" });
  expect(state.commits).toBe(0);
});

// Kills: processing a request that does not pass the wire schema.
test("malformed requests do not read measurements or commit", async () => {
  const { queue, state } = setup();
  state.load = 0;
  expect(await queue.acquire({ ...request, waitMs: 0, ttlS: 0 })).toEqual({
    kind: "invalid-request",
  });
  expect(state.calls).toBe(0);
  expect(state.commits).toBe(0);
});

// Kills: a default wait that never resolves without an external wake.
test("default scheduler reaches the deadline with no external wake", async () => {
  const { queue, state } = setup({}, true);
  const { promise, resolve } = Promise.withResolvers<"timer did not wake">();
  const timer = setTimeout(() => {
    resolve("timer did not wake");
  }, 500);
  try {
    expect(await Promise.race([queue.acquire({ ...request, waitMs: 20 }), promise])).toEqual({
      reason: "LoadHigh",
    });
    expect(state.calls).toBe(2);
    expect(state.commits).toBe(0);
  } finally {
    clearTimeout(timer);
  }
}, 1000);

// Kills: leaving a decided high-priority acquire pending until a later promise continuation.
test("grant clears the priority entry synchronously", async () => {
  const { queue, state, scheduler } = setup();
  const high = queue.acquire({ ...request, priority: 3 });
  state.load = 0;
  scheduler.wake();
  await Promise.resolve();
  const low = queue.acquire({ ...request, priority: 1, waitMs: 0 });
  expect(await low).toMatchObject({ kind: "granted", effectivePriority: 1 });
  expect(await high).toMatchObject({ kind: "granted", effectivePriority: 3 });
  expect(state.commits).toBe(2);
});

// Kills: committing from the initial catalogue after kind, class, flavour, OS, Bun or policy changes during evaluation.
test.each([
  ["kind", "KindNotOffered"],
  ["class", "ClassUnknown"],
  ["flavour", "FlavourUnavailable"],
  ["os", "FlavourUnavailable"],
  ["bun", "ToolchainMissing"],
  ["network.runtime", "KindNotOffered"],
] as const)("fresh catalogue changes to %s prevent commit", async (field, reason) => {
  const c = catalogue();
  const mergedClass = { ...selectedClass, flavours: ["linux-container", "darwin-native"] } as const;
  c.classes = [{ ...mergedClass, flavours: [...mergedClass.flavours] }];
  c.flavours.push({ flavour: "darwin-native", bun: ["1.4.3"] });
  const { queue, state } = setup({
    catalogue: () => c,
    gateInputs: () => {
      switch (field) {
        case "kind": {
          c.classes = [];
          break;
        }
        case "class": {
          c.classes = [{ ...selectedClass, id: "other" }];
          break;
        }
        case "flavour": {
          c.flavours = [];
          break;
        }
        case "os": {
          c.flavours = [{ flavour: "darwin-native", bun: ["1.4.3"] }];
          break;
        }
        case "bun": {
          c.flavours = [{ flavour: "linux-container", bun: ["1.4.2"] }];
          break;
        }
        case "network.runtime": {
          c.classes = [
            { ...selectedClass, network: { ...selectedClass.network, runtime: "brokered" } },
          ];
          break;
        }
      }
      return { load1: 0, hostMemoryAvailableGiB: 10, swapPct: 0, guardBand: "open" };
    },
  });
  expect(
    await queue.acquire({
      ...request,
      waitMs: 0,
      ...(field === "flavour" ? { flavour: "linux-container" } : {}),
      requirements: { os: "linux", bun: "1.4.3" },
    }),
  ).toEqual({ reason });
  expect(state.commits).toBe(0);
});

// Kills: losing a waiter's state across many wakes or reevaluating after its terminal decision.
test("repeated wakes re-evaluate once per wait and settle at the deadline", async () => {
  const { queue, state, scheduler } = setup();
  const pending = queue.acquire(request);
  for (let index = 0; index < 1024; index += 1) {
    expect(scheduler.callbacks).toHaveLength(1);
    scheduler.wake();
    await Promise.resolve();
  }
  scheduler.advance(request.waitMs);
  expect(await pending).toEqual({ reason: "LoadHigh" });
  expect(state.calls).toBe(1026);
  expect(scheduler.callbacks).toHaveLength(0);
});

// Kills: committing a changed class without rechecking its resource limits.
test("a changed class is accounted for before any commit", async () => {
  const c = catalogue();
  const { queue, state, scheduler } = setup({
    catalogue: () => c,
    gateInputs: () => {
      c.classes = [{ ...selectedClass, limits: { ...selectedClass.limits, memGiB: 11 } }];
      return { load1: 0, hostMemoryAvailableGiB: 100, swapPct: 0, guardBand: "open" };
    },
  });
  const pending = queue.acquire(request);
  scheduler.advance(request.waitMs);
  expect(await pending).toEqual({ reason: "PoolMemoryExhausted" });
  expect(state.commits).toBe(0);
});
