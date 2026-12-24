import type { BackendProbe, IsolationBackend, WorkspaceRevalidation } from "@cell/executor";

import { SyncPlanResponseSchema } from "@cell/contract";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";

import type { WorkspaceReuseStore } from "../src/workspace-reuse-store.js";

import { createNodeService, type NodeServiceDependencies } from "../src/index.js";
import { createNodeLogger, type NodeLog, NodeLogSchema } from "../src/lease-journal.js";
import { LeaseStore } from "../src/lease-store.js";
import { createHealth } from "../src/node-service/health.js";
import { createObservations } from "../src/node-service/observations.js";
import {
  provisionWithReuse,
  type WorkspaceAdoptDeps,
  type WorkspaceAdoptEvent,
} from "../src/node-service/workspace-adopt.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, refused } from "./node-service-fixture.js";

// Kills: ignoring orphan inventory or cleanup failures, double-counting sweep retries, or missing wire, sync or early plan rejection counters.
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
      gitInRejects: 0,
      decodeGuardTrips: 0,
    });
    const granted = await lease(service, f);
    refused(
      await exchange(service, granted, "sync-plan", { manifest: [{ path: "bad" }] }),
      "reject",
    );
    refused(
      await exchange(service, granted, "sync-apply", { planId: "unknown", bytes: 1 }),
      "reject",
    );
    expect(service.snapshot().counters).toMatchObject({ syncRejects: 2, decodeGuardTrips: 0 });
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
      syncRejects: 2,
      gitInRejects: 0,
      decodeGuardTrips: 1,
    });
    expect(snapshot.phases.stateOpen.count).toBe(1);
    expect(snapshot.phases.workspaceRecovery.count).toBe(1);
    expect(snapshot.phases.request.count).toBe(3);
    expect(snapshot.phases.request.totalMs).toBeGreaterThanOrEqual(0);
    expect(service.snapshot()).toEqual(snapshot);
  } finally {
    await service.close();
  }
});

// Kills: retaining clean retirements in the retry dedup set, or counting the same unresolved stop twice.
test("retirements are counted without keeping dedup entries for clean stops", () => {
  const observations = createObservations();
  const slots = Array.from({ length: 100 }, (_, index) => `slot-${String(index)}`);
  for (const slot of slots) {
    observations.cleanup("pool", slot, { cleaned: true, retire: "prepare" });
  }
  expect(observations.snapshot().counters.leakedSlots).toBe(100);
  expect(observations.unresolvedCleanupCount()).toBe(0);

  observations.cleanup("pool", "retry", { cleaned: false });
  observations.cleanup("pool", "retry", { cleaned: false, retire: "prepare" });
  expect(observations.unresolvedCleanupCount()).toBe(1);
  observations.cleanup("pool", "retry", { cleaned: true, retire: "prepare" });
  expect(observations.snapshot().counters.leakedSlots).toBe(101);
  expect(observations.unresolvedCleanupCount()).toBe(0);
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

// Kills: inserting a row per refusal, logging only the inserted row, or reusing its timestamp.
test("repeated refusals share one outbox row but log each attempt at its own time", async (): Promise<void> => {
  using file = temporaryDatabase();
  const f = configure(file.path);
  const lines: string[] = [];
  const service = await createNodeService({
    ...f.deps,
    onLog(line): void {
      lines.push(line);
    },
  });
  try {
    const firstAttemptAtS = f.base.state.now;
    const attempts = [firstAttemptAtS, firstAttemptAtS + 5];
    const input = { ...acquireInput, kind: "terminal", class: "terminal" };
    for (const atS of attempts) {
      f.base.state.now = atS;
      expect(data(await service.control.acquire(f.base.auth(input)))).toMatchObject({
        ok: false,
        reason: "KindNotOffered",
      });
    }
    using db = new Database(file.path);
    expect(db.query("SELECT client, kind, reason, atS FROM events").all()).toEqual([
      { client: input.client, kind: "refuse", reason: "KindNotOffered", atS: firstAttemptAtS },
    ]);
    const logs = lines.map((line): NodeLog => {
      const decoded: unknown = JSON.parse(line);
      return NodeLogSchema.parse(decoded);
    });
    expect(logs).toEqual(
      attempts.map((atS): NodeLog => ({
        node: f.deps.node,
        kind: "refuse",
        code: "KindNotOffered",
        atS,
      })),
    );
  } finally {
    await service.close();
  }
});

// Kills: probing per scrape, failing to coalesce in-flight probes, or serving stale success after a failed refresh.
test("concurrent readiness checks share a backend probe and refresh only after the TTL", async () => {
  using db = temporaryDatabase();
  const { deps } = configure(db.path);
  const closed = new AbortController();
  const first = Promise.withResolvers<BackendProbe>();
  const started = Promise.withResolvers<undefined>();
  let probes = 0;
  let now = 0;
  const replacements = new WeakMap<IsolationBackend, IsolationBackend>();
  const resolve: NodeServiceDependencies["resolveBackend"] = (flavour, classId) => {
    const backend = deps.resolveBackend(flavour, classId);
    if (backend === undefined) return undefined;
    const existing = replacements.get(backend);
    if (existing !== undefined) return existing;
    const replacement = {
      ...backend,
      probe(): Promise<BackendProbe> {
        probes += 1;
        started.resolve(undefined);
        return probes === 1 ? first.promise : Promise.reject(new Error("probe failed"));
      },
    };
    replacements.set(backend, replacement);
    return replacement;
  };
  const health = createHealth(
    () => deps.admission.catalogue(),
    resolve,
    closed.signal,
    () => true,
    {
      probeTtlMs: 10,
      now: () => now,
    },
  );
  const replies = Promise.all(Array.from({ length: 8 }, () => health()));
  expect(await Promise.race([started.promise, replies])).toBeUndefined();
  first.resolve({ available: true, detail: "available" });
  expect(await replies).toEqual(Array.from({ length: 8 }, () => ({ live: true, ready: true })));
  expect(probes).toBe(1);
  now = 9;
  expect(await health()).toEqual({ live: true, ready: true });
  expect(probes).toBe(1);
  now = 10;
  expect(await health()).toEqual({ live: true, ready: false, reason: "backend-unavailable" });
  expect(probes).toBe(2);
  expect(await health()).toEqual({ live: true, ready: false, reason: "backend-unavailable" });
  expect(probes).toBe(2);
  closed.abort();
  expect(await health()).toEqual({ live: false, ready: false, reason: "closed" });
});

// Kills: relying on cached backend success when a required table, column, index or trigger is missing, the schema version is invalid, or the journal cannot be written.
test.each([
  "DROP TABLE leases",
  "DROP TABLE events",
  "DROP TABLE dependency_quarantine",
  "ALTER TABLE workspaces DROP COLUMN manifest",
  "DROP INDEX occupied_slots",
  "DROP TRIGGER require_workspace_owner",
  "PRAGMA user_version = 0",
  "CREATE TRIGGER block_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  "CREATE TRIGGER ignore_events BEFORE INSERT ON events BEGIN SELECT RAISE(IGNORE); END",
])("readiness fails closed after %s", async (sql) => {
  using file = temporaryDatabase();
  const f = configure(file.path);
  const replacements = new WeakMap<IsolationBackend, IsolationBackend>();
  const service = await createNodeService({
    ...f.deps,
    resolveBackend(flavour, classId): ReturnType<typeof f.deps.resolveBackend> {
      const backend = f.deps.resolveBackend(flavour, classId);
      if (backend === undefined) return undefined;
      const existing = replacements.get(backend);
      if (existing !== undefined) return existing;
      const replacement = {
        ...backend,
        probe: (): Promise<BackendProbe> =>
          Promise.resolve({ available: true, detail: "available" }),
      };
      replacements.set(backend, replacement);
      return replacement;
    },
  });
  try {
    expect(await service.health()).toEqual({ live: true, ready: true });
    using db = new Database(file.path);
    db.run("PRAGMA foreign_keys = OFF");
    db.run(sql);
    expect(await service.health()).toEqual({
      live: true,
      ready: false,
      reason: "state-unavailable",
    });
  } finally {
    await service.close();
  }
});

// Kills: committing the state probe's journal write or publishing it as a lease event.
test("the state probe leaves the journal and its sequence untouched", () => {
  using file = temporaryDatabase();
  const observed: unknown[] = [];
  const store = new LeaseStore(
    file.path,
    () => 0,
    undefined,
    (event) => {
      observed.push(event);
    },
  );
  try {
    expect(store.probeState()).toBe(true);
    expect(store.eventTail()).toBe(0);
    expect(observed).toEqual([]);
    using db = new Database(file.path);
    expect(db.query("SELECT id FROM events").all()).toEqual([]);
  } finally {
    store.close();
  }
});

// Kills: requiring a successful metadata lookup before stopping an existing isolation unit.
test("shutdown still terminates the unit when the observation lookup throws", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const service = await createNodeService(f.deps);
  try {
    const granted = await lease(service, f);
    const lookup = spyOn(LeaseStore.prototype, "lookupLease").mockImplementation((): never => {
      throw new Error("lookup failed");
    });
    try {
      await service.close();
      expect(f.controls.cleanups).toEqual([granted.leaseId]);
    } finally {
      lookup.mockRestore();
    }
  } finally {
    await service.close();
  }
});

// Kills: logging a rollback fallback directly to the console when no callback is configured.
test("rollback diagnostics go only to configured callbacks", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const id = "a".repeat(32);
    createNodeLogger("node").rollbackFailed(id, 1);
    const observed: unknown[] = [];
    createNodeLogger("node", undefined, (event) => {
      observed.push(event);
    }).rollbackFailed(id, 1);
    expect(observed).toEqual([{ kind: "acquire-rollback-failed", leaseId: id }]);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

async function settleWithinMillisecond<T>(operation: Promise<T>): Promise<"settled" | "blocked"> {
  return await Promise.race([
    operation.then((): "settled" => "settled"),
    Bun.sleep(1).then((): "blocked" => "blocked"),
  ]);
}

// Kills: awaiting asynchronous sink delivery in a committed lease operation or surfacing its completion as the operation's failure.
test("a slow asynchronous log sink neither blocks nor fails lease operations", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  const gates: ReturnType<typeof Promise.withResolvers<undefined>>[] = [];
  const releaseSinks = (): void => {
    for (const gate of gates) gate.resolve(undefined);
  };
  const service = await createNodeService({
    ...f.deps,
    onLog(): Promise<void> {
      const gate = Promise.withResolvers<undefined>();
      gates.push(gate);
      return gate.promise;
    },
  });
  try {
    const acquisition = lease(service, f);
    const acquireOutcome = await settleWithinMillisecond(acquisition);
    if (acquireOutcome === "blocked") releaseSinks();
    const granted = await acquisition;
    expect(acquireOutcome).toBe("settled");

    const releasing = service.control.release(f.base.auth({ leaseId: granted.leaseId }));
    const releaseOutcome = await settleWithinMillisecond(releasing);
    if (releaseOutcome === "blocked") releaseSinks();
    expect(data(await releasing)).toEqual({ released: true });
    expect(releaseOutcome).toBe("settled");
    expect(gates.length).toBeGreaterThanOrEqual(2);
  } finally {
    releaseSinks();
    await service.close();
  }
});

const failingSinks = {
  throwing(): never {
    throw new Error("sink failed");
  },
  async rejecting(): Promise<void> {
    await Promise.resolve();
    throw new Error("sink failed");
  },
};

// Kills: letting a throwing sink interrupt committed work or leaving a rejecting sink unhandled.
test.each(Object.entries(failingSinks))(
  "lease operations survive a %s log sink",
  async (_kind, onLog) => {
    using db = temporaryDatabase();
    const f = configure(db.path);
    let delivered = 0;
    const service = await createNodeService({
      ...f.deps,
      onLog(): Promise<void> {
        delivered += 1;
        return onLog();
      },
    });
    try {
      const granted = await lease(service, f);
      const released = await service.control.release(f.base.auth({ leaseId: granted.leaseId }));
      expect(data(released)).toEqual({ released: true });
      // Give the test runner an event-loop turn to report unhandled rejections.
      await Bun.sleep(0);
      expect(delivered).toBe(3);
      expect(f.controls.cleanups).toEqual([granted.leaseId]);
    } finally {
      await service.close();
    }
  },
);

// Kills: counting terminal initial authorization outcomes or ignoring a revoked sync grant.
test("initial sync authorization counts a grant rejection but not a preempted or expired lease", async () => {
  using file = temporaryDatabase();
  const f = configure(file.path);
  const service = await createNodeService(f.deps);
  try {
    const live = await lease(service, f);
    using db = new Database(file.path);
    db.run("UPDATE leases SET execVerbs = ? WHERE id = ?", [
      JSON.stringify(["probe"]),
      live.leaseId,
    ]);
    const args = { manifest: [] };
    refused(await exchange(service, live, "sync-plan", args), "reject");
    expect(service.snapshot().counters.syncRejects).toBe(1);
    expect(data(await service.control.preempt(live.leaseId)).preempted).toBe(true);
    refused(await exchange(service, live, "sync-plan", args), "preempted");
    f.base.state.now = live.expiresAt;
    refused(await exchange(service, live, "sync-plan", args), "lease_invalid");
    expect(service.snapshot().counters.syncRejects).toBe(1);
  } finally {
    await service.close();
  }
});

type WorkspaceAdoptLog = Extract<NodeLog, { kind: "workspace-adopt" }>;

const adoptionLease = {
  leaseId: "a".repeat(32),
  client: "client",
  kind: "check",
  workspaceKey: "key",
  flavour: "linux-container",
  class: "default",
} as const;
const adoptionDonor = "b".repeat(32);
const clean: WorkspaceRevalidation = { verdict: "clean", manifest: [] };
const drift: WorkspaceRevalidation = { verdict: "drift", manifest: [], stale: ["stale"] };
const taintReasons = [
  "protected-component",
  "escaping-symlink",
  "hardlink",
  "special-file",
  "setuid",
] as const;
const unprovenReasons = [
  "inspector-failed",
  "inspector-timeout",
  "budget-exceeded",
  "manifest-unreadable",
  "publish-pending",
] as const;

function reuseStoreDouble(): WorkspaceReuseStore {
  const claim = {
    donorId: adoptionDonor,
    donorState: "released",
    endedAtS: 1,
    needsRevalidation: false,
  };
  return {
    claimForReuse: () => claim,
    beginMove: () => undefined,
    endMove: () => undefined,
    recordDonorUsage: () => undefined,
    recentDonorUsage: () => undefined,
    donorManifest: () => [],
    donorViews: () => [],
    markQuarantined: () => undefined,
    releaseClaim: () => undefined,
    markLeaseQuarantined: () => undefined,
    markAdopted: () => undefined,
    taintClaim: () => undefined,
  } as unknown as WorkspaceReuseStore;
}

function adoptionDeps(
  events: WorkspaceAdoptEvent[],
  verdict: WorkspaceRevalidation,
): WorkspaceAdoptDeps {
  return {
    createWorkspace: (id) => Promise.resolve(`/workspace/${id}`),
    setOwned: () => undefined,
    reuse: "on",
    backend: {
      measureWorkspaceTree: () => Promise.resolve({ bytes: 1, inodes: 1 }),
      revalidateWorkspace: () => Promise.resolve(verdict),
      adoptWorkspaceTree: () => Promise.resolve(`/workspace/${adoptionLease.leaseId}`),
      quarantineWorkspaceTree: () => Promise.resolve(),
      measureQuarantinedTree: () => Promise.resolve(undefined),
      removeQuarantinedTree: () => Promise.resolve(),
      sweepWorkspaceStage: () => Promise.resolve(),
    },
    reuseStore: reuseStoreDouble(),
    workspaces: {
      markWorkspaceUnready: () => 1,
      commitWorkspace: () => true,
    },
    onWorkspaceAdopt: (event): void => {
      events.push(event);
    },
  };
}

async function adoptionEvents(
  verdict: WorkspaceRevalidation = clean,
  overrides: Partial<WorkspaceAdoptDeps> = {},
  lease: Parameters<typeof provisionWithReuse>[1] = adoptionLease,
): Promise<WorkspaceAdoptEvent[]> {
  const events: WorkspaceAdoptEvent[] = [];
  await provisionWithReuse({ ...adoptionDeps(events, verdict), ...overrides }, lease);
  return events;
}

function tainted(reason: (typeof taintReasons)[number]): WorkspaceRevalidation {
  return { verdict: "tainted", reason, path: "tree" };
}

function unproven(reason: (typeof unprovenReasons)[number]): WorkspaceRevalidation {
  return { verdict: "unproven", reason };
}

async function verdictEvents(): Promise<WorkspaceAdoptEvent[]> {
  const events: WorkspaceAdoptEvent[] = [];
  for (const reason of taintReasons) events.push(...(await adoptionEvents(tainted(reason))));
  for (const reason of unprovenReasons) events.push(...(await adoptionEvents(unproven(reason))));
  for (const verdict of [clean, drift]) {
    events.push(...(await adoptionEvents(verdict)));
    events.push(...(await adoptionEvents(verdict, { reuse: "revalidate-only" })));
  }
  return events;
}

async function outcomeEvents(): Promise<WorkspaceAdoptEvent[]> {
  const events = await verdictEvents();
  const failingFence = {
    markWorkspaceUnready: (): number => {
      throw new Error("fence unavailable");
    },
    commitWorkspace: (): boolean => true,
  };
  events.push(...(await adoptionEvents(clean, { workspaces: failingFence })));
  events.push(
    ...(await adoptionEvents(clean, {
      workspaces: { markWorkspaceUnready: () => 1, commitWorkspace: () => false },
    })),
  );
  events.push(...(await adoptionEvents(clean, { reuseStore: undefined })));
  events.push(...(await adoptionEvents(clean, { backend: undefined })));
  events.push(
    ...(await adoptionEvents(clean, {
      reuseStorage: () => ({ required: true, limit: "unenforced" }),
    })),
  );
  events.push(...(await adoptionEvents(clean, {}, { leaseId: adoptionLease.leaseId })));
  events.push(
    ...(await adoptionEvents(clean, {
      workspaceStorageRemaining: () => ({ bytes: 0, entries: 0 }),
    })),
  );
  return events;
}

// Kills: emitting an adoption outcome or verdict missing from NodeLogSchema, which the node logger silently drops.
test("every emitted workspace adoption outcome and verdict parses as a node log", async () => {
  const events = await outcomeEvents();
  for (const event of events) {
    const parsed = NodeLogSchema.safeParse({ ...event, node: "node", atS: 1 });
    expect(parsed.success).toBe(true);
  }
  const outcomes = events.map(({ outcome }) => outcome);
  const verdicts = events.flatMap(({ verdict }) => (verdict === undefined ? [] : [verdict]));
  const expectedOutcomes: WorkspaceAdoptLog["outcome"][] = [
    "adopted",
    "fallback-fresh",
    "rejected:fence",
    "skipped:backend-unsupported",
    "skipped:no-donor",
    "skipped:over-quota",
    "skipped:revalidate-only",
    "skipped:storage-isolation",
    "skipped:unsupported",
    ...taintReasons.map((reason): WorkspaceAdoptLog["outcome"] => `rejected:${reason}`),
    ...unprovenReasons.map((reason): WorkspaceAdoptLog["outcome"] => `rejected:${reason}`),
  ];
  const expectedVerdicts: NonNullable<WorkspaceAdoptLog["verdict"]>[] = [
    "clean",
    "drift",
    ...taintReasons.map((reason): NonNullable<WorkspaceAdoptLog["verdict"]> => `tainted:${reason}`),
    ...unprovenReasons.map(
      (reason): NonNullable<WorkspaceAdoptLog["verdict"]> => `unproven:${reason}`,
    ),
  ];
  expect([...new Set(outcomes)].sort()).toEqual(expectedOutcomes.sort());
  expect([...new Set(verdicts)].sort()).toEqual(expectedVerdicts.sort());
});

// Kills: omitting quota rejection or counting terminal lease state during the activity recheck.
test.each([
  { code: "quota", counters: { syncRejects: 1, decodeGuardTrips: 0 } },
  { code: "lease_invalid", counters: { syncRejects: 0, decodeGuardTrips: 1 } },
] as const)("classifies $code during the sync activity recheck", async ({ code, counters }) => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  let descriptions = 0;
  let expiresAt = 0;
  const service = await createNodeService({
    ...f.deps,
    describeDataPlane(flavour, classId) {
      const config = f.deps.describeDataPlane(flavour, classId);
      if (expiresAt === 0) return config;
      descriptions += 1;
      if (code === "lease_invalid" && descriptions === 1) f.base.state.now = expiresAt;
      return { ...config, transferMaxBytes: descriptions === 1 ? 1 : 0 };
    },
  });
  try {
    const granted = await lease(service, f);
    const planned = await exchange(service, granted, "sync-plan", { manifest: [] });
    const { planId } = SyncPlanResponseSchema.parse(JSON.parse(planned.stdout.toString()));
    expiresAt = granted.expiresAt;
    const manifest = [
      { path: "source", type: "file", size: 1, mtime: 0, mode: 0o644, sha256: "a".repeat(64) },
    ];
    const result =
      code === "quota"
        ? await exchange(service, granted, "sync-plan", { manifest })
        : await exchange(service, granted, "sync-apply", { planId, bytes: 1 }, Uint8Array.of(0));
    refused(result, code);
    expect(descriptions).toBe(2);
    expect(service.snapshot().counters).toMatchObject(counters);
  } finally {
    await service.close();
  }
});
