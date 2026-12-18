import { expect, test } from "bun:test";

import { createNodeService } from "../src/index.js";
import { NodeLogSchema } from "../src/lease-journal.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, refused } from "./node-service-fixture.js";

// Kills: ignoring orphan inventory or cleanup failures, double-counting sweep retries, and missing wire or sync rejection counters.
test("scrapes independent incident counters and phase timings without resetting them", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const orphan = "a".repeat(32);
  f.deps.liveLeaseIds = (): ReadonlySet<string> => new Set([orphan]);
  const service = await createNodeService(f.deps);
  try {
    expect(service.snapshot().counters).toEqual({
      orphanUnits: 1,
      leakedSlots: 0,
      syncRejects: 0,
      decodeGuardTrips: 0,
    });
    const granted = await lease(service, f);
    refused(
      await exchange(service, granted, "sync-plan", { manifest: [{ path: "bad" }] }),
      "reject",
    );
    expect(service.snapshot().counters).toMatchObject({ syncRejects: 1, decodeGuardTrips: 0 });
    const exit = await service.handle({
      clientId: "client",
      originalCommand: "hello",
      stdin: new ReadableStream({
        start: (controller): void => {
          controller.close();
        },
      }),
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(exit).toBe(65);
    f.controls.failCleanup = true;
    await service.control.release(f.base.auth({ leaseId: granted.leaseId }));
    await service.control.sweep();
    const snapshot = service.snapshot();
    expect(snapshot.counters).toEqual({
      orphanUnits: 1,
      leakedSlots: 1,
      syncRejects: 1,
      decodeGuardTrips: 1,
    });
    expect(snapshot.phases.stateOpen.count).toBe(1);
    expect(snapshot.phases.workspaceRecovery.count).toBe(1);
    expect(snapshot.phases.request.count).toBe(2);
    expect(snapshot.phases.request.totalMs).toBeGreaterThanOrEqual(0);
    expect(service.snapshot()).toEqual(snapshot);
  } finally {
    await service.close();
  }
});

// Kills: omitting committed transitions, emitting an untyped preempt reason, or logging duplicate preemptions.
test("every line in a lease lifecycle matches the structured log schema", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const lines: string[] = [];
  const service = await createNodeService({
    ...f.deps,
    onLog: (line): void => {
      lines.push(line);
    },
  });
  try {
    const granted = await lease(service, f);
    expect(data(await service.control.preempt(granted.leaseId)).preempted).toBe(true);
    expect(data(await service.control.preempt(granted.leaseId)).preempted).toBe(false);
    expect(
      data(
        await service.control.acquire(
          f.base.auth({ ...acquireInput, kind: "terminal", class: "terminal" }),
        ),
      ),
    ).toMatchObject({ ok: false, reason: "KindNotOffered" });
  } finally {
    await service.close();
  }
  const logs = lines.map((line) => {
    const decoded: unknown = JSON.parse(line);
    return NodeLogSchema.parse(decoded);
  });
  expect(logs.map(({ kind }) => kind)).toEqual(["acquire", "preempt", "cleaned", "refuse"]);
  expect(logs.find(({ kind }) => kind === "preempt")).toMatchObject({ reason: "requested" });
  expect(logs.find(({ kind }) => kind === "refuse")).toMatchObject({ code: "KindNotOffered" });
});

// Kills: caching readiness across probe failures or treating backend failure as process death.
test("readiness follows the fake backend while liveness survives its failure", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  let available = true;
  const deps: Parameters<typeof createNodeService>[0] = {
    ...f.deps,
    resolveBackend(flavour, classId) {
      const backend = f.deps.resolveBackend(flavour, classId);
      return backend === undefined
        ? undefined
        : { ...backend, probe: () => Promise.resolve({ available, detail: "fake probe" }) };
    },
  };
  const service = await createNodeService(deps);
  try {
    expect(await service.health()).toEqual({ live: true, ready: true });
    available = false;
    expect(await service.health()).toEqual({
      live: true,
      ready: false,
      reason: "backend-unavailable",
    });
    available = true;
    expect(await service.health()).toEqual({ live: true, ready: true });
  } finally {
    await service.close();
  }
  expect(await service.health()).toEqual({ live: false, ready: false, reason: "closed" });
});
