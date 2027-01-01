import {
  AcquireResponseSchema,
  type DataPlaneVerb,
  decodeExecToken,
  type NodeSandboxRefusal,
} from "@cell/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { AdmissionCatalogue, ControlPlaneDependencies, ControlUnits } from "../src/index.js";

import { catalogue, selectedClass } from "./admission-fixtures.js";
import {
  acquire,
  acquireInput,
  data,
  fixture,
  internal,
  setup,
  stream,
} from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";

type Config = ReturnType<typeof fixture>;
type RefusalCase = {
  reason: NodeSandboxRefusal;
  change?: (config: Config) => void;
  input?: Partial<typeof acquireInput>;
};

const refusalCases: RefusalCase[] = [
  {
    reason: "SandboxDisabled",
    change: ({ deps }): void => {
      deps.admission.catalogue = (): AdmissionCatalogue => ({ ...catalogue(), enabled: false });
    },
  },
  {
    reason: "Draining",
    change: ({ deps }): void => {
      deps.initialDraining = true;
    },
  },
  { reason: "KindNotOffered", input: { kind: "service" } },
  { reason: "ClassUnknown", input: { class: "unknown" } },
  { reason: "FlavourUnavailable", input: { flavour: "darwin-native" } },
  { reason: "ToolchainMissing", input: { requirements: { bun: "1.2.3" } } },
  {
    reason: "PoolMemoryExhausted",
    change: ({ deps }): void => {
      deps.admission.poolTotals.memGiB = 0;
    },
  },
  {
    reason: "CpuQuotaExhausted",
    change: ({ deps }): void => {
      deps.admission.poolTotals.cpuQuotaPct = 0;
    },
  },
  {
    reason: "ConcurrencyCap",
    change: ({ deps }): void => {
      deps.admission.poolTotals.slots = 0;
    },
  },
  { reason: "HostMemoryHeadroomLow", change: measurements({ hostMemoryAvailableGiB: 0 }) },
  { reason: "LoadHigh", change: measurements({ load1: 2 }) },
  { reason: "SwapHigh", change: measurements({ swapPct: 2 }) },
  { reason: "DiskLow", change: hostGate({ minDiskGiB: 10 }) },
  { reason: "InodesLow", change: hostGate({ minInodesPct: 50 }) },
  { reason: "OnBattery", change: hostGate({ requireAc: true }) },
  { reason: "ThermalHigh", change: hostGate({ maxThermal: "fair" }) },
  { reason: "InferenceGuardClosed", change: measurements({ guardBand: "closed" }) },
  {
    reason: "ClientQuotaExceeded",
    change: ({ deps }): void => {
      deps.admission.activeLeaseLimit = 0;
    },
  },
];

function measurements(values: Record<string, unknown>): (config: Config) => void {
  return ({ deps }) => {
    deps.admission.gateInputs = (): unknown => ({
      load1: 0,
      hostMemoryAvailableGiB: 10,
      swapPct: 0,
      guardBand: "open",
      ...values,
    });
  };
}

function hostGate(
  threshold: Partial<Config["deps"]["admission"]["thresholds"]>,
): (config: Config) => void {
  return ({ deps }) => {
    Object.assign(deps.admission.thresholds, threshold);
    deps.admission.hostFacts = (): unknown => ({
      freeDiskGiB: 1,
      freeInodesPct: 1,
      onAc: false,
      thermal: "serious",
    });
  };
}

// Kills: converting a node refusal to a transport error, omitting the refusal event or starting a unit after refusal.
test.each(refusalCases)(
  "acquire publishes $reason as a contract refusal",
  async ({ reason, change, input }) => {
    await using f = setup(change);
    const events = await stream(f);
    const reply = data(await f.plane.acquire(f.auth({ ...acquireInput, ...input })));
    expect(AcquireResponseSchema.parse(reply)).toMatchObject({ ok: false, reason });
    expect((await events.next()).value).toMatchObject({
      data: { type: "refuse", reason, client: "client" },
    });
    expect(f.started).toEqual([]);
    await events.return?.();
  },
);

// Kills: reporting a full acquire queue as an internal error, or losing the node versus client scope in the detail.
test.each([
  { option: "maxPending", detail: "AcquireQueueFull" },
  { option: "maxPendingPerClient", detail: "ClientAcquireQueueFull" },
] as const)(
  "a full acquire queue ($option) is a ConcurrencyCap refusal",
  async ({ option, detail }) => {
    await using f = setup((config) => {
      measurements({ load1: 2 })(config);
      config.deps.admission[option] = 0;
    });
    const reply = data(await f.plane.acquire(f.auth({ ...acquireInput, waitMs: 10 })));
    expect(AcquireResponseSchema.parse(reply)).toMatchObject({
      ok: false,
      reason: "ConcurrencyCap",
      detail,
    });
    expect(f.started).toEqual([]);
  },
);

// Kills: opening a second independently restarted store, skipping unit start, or minting for the entire lease lifetime.
test("acquire starts the durable grant and caps the exec token", async () => {
  await using f = setup(({ deps }) => {
    deps.admission.catalogue = (): AdmissionCatalogue => ({
      ...catalogue(),
      classes: [{ ...selectedClass, kind: "build", maxTtlS: 1800 }],
    });
  });
  const reply = await acquire(f, { ...acquireInput, kind: "build", ttlS: 1800 });
  expect(AcquireResponseSchema.parse(reply)).toEqual(reply);
  expect(reply.expiresAt).toBe(1900);
  expect(decodeExecToken(reply.execToken)).toMatchObject({
    leaseId: reply.leaseId,
    client: "client",
    node: "sample-node",
    class: "small",
    kind: "build",
    workspaceKey: reply.workspaceKey,
    iat: 100,
    exp: 1000,
  });
  expect(f.started).toEqual([reply.leaseId]);
  expect(f.state.restarts).toBe(1);
});

// Kills: leaving an active row on unit-start failure, dropping acquire/release, or not confirming cleanup or retirement.
test.each([false, true])("failed unit start rolls back (retire=%s)", async (retire) => {
  await using f = setup(({ deps }) => {
    deps.units.start = (): ReturnType<ControlUnits["start"]> =>
      Promise.resolve(retire ? { ok: false, retire: "slot unusable" } : { ok: false });
    if (retire)
      deps.units.terminate = (): ReturnType<ControlUnits["terminate"]> =>
        Promise.resolve({ cleaned: false });
  });
  using db = new Database(f.path);
  const events = await stream(f);
  expect(await f.plane.acquire(f.auth(acquireInput))).toEqual(internal);
  const leases = data(await f.plane.list(f.auth({})));
  expect(leases.map(({ state }) => state)).toEqual(["released"]);
  expect((await events.next()).value).toMatchObject({ data: { type: "acquire" } });
  expect((await events.next()).value).toMatchObject({ data: { type: "release" } });
  expect(db.query("SELECT kind FROM events ORDER BY id").all()).toEqual([
    { kind: "acquire" },
    { kind: "release" },
    { kind: retire ? "retire" : "cleaned" },
  ]);
  expect(db.query("SELECT cleanupPending FROM leases").get()).toEqual({
    cleanupPending: Number(retire),
  });
  await events.return?.();
});

// Kills: suppressing a mint failure or failing to undo a grant on mint or grant-response validation failure.
test.each(["mint", "response"])(
  "failed %s validation rolls back after starting a unit",
  async (failure) => {
    let started = false;
    await using f = setup(({ deps, started: ids }) => {
      deps.units.start = (lease): ReturnType<ControlUnits["start"]> => {
        started = true;
        ids.push(lease.leaseId);
        return Promise.resolve({ ok: true });
      };
      if (failure === "mint")
        deps.execVerbs = (): DataPlaneVerb[] => (started ? ["hello"] : ["hello", "version"]);
      else
        deps.sshEndpoint = (): ReturnType<ControlPlaneDependencies["sshEndpoint"]> => ({
          host: "-invalid",
          user: "sandbox",
          port: 22,
          hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
        });
    });
    expect(await f.plane.acquire(f.auth(acquireInput))).toEqual(internal);
    expect(f.terminated).toEqual(f.started.map((id) => [id, "released"]));
    expect(data(await f.plane.list(f.auth({})))).toMatchObject([{ state: "released" }]);
  },
);

// Kills: allowing unusable exec key material or alias grants at construction.
test("invalid initial exec key or grants fail before opening the store", () => {
  using db = temporaryDatabase();
  const f = fixture(db.path);
  expect(() =>
    setup(({ deps }) => {
      deps.execTokenKey = new Uint8Array(31);
    }),
  ).toThrow();
  expect(() =>
    setup(({ deps }) => {
      deps.execVerbs = (): DataPlaneVerb[] => ["hello"];
    }),
  ).toThrow();
  expect(f.state.restarts).toBe(0);
});

// Kills: granting an acquire that declares outputs and dropping the declaration instead of refusing it.
test.each([
  { grant: "no", classes: [selectedClass] },
  { grant: "an", classes: [{ ...selectedClass, export: true }] },
])(
  "acquire with outputs for a class with $grant export grant is BAD_REQUEST",
  async ({ classes }) => {
    await using f = setup(({ deps }) => {
      deps.admission.catalogue = (): AdmissionCatalogue => ({
        ...catalogue(),
        classes: [...classes],
      });
    });
    const input = { ...acquireInput, outputs: { paths: [".cell-export/a.csv"] } };
    expect(await f.plane.acquire(f.auth(input))).toEqual({
      ok: false,
      error: { code: "BAD_REQUEST", message: "Bad request" },
    });
    expect(f.started).toEqual([]);
  },
);

// Kills: minting the export verbs for a class without the export grant because the claims schema admits them for check.
test("exec verbs that grant export to a class without the grant fail at construction", () => {
  expect(() =>
    setup(({ deps }) => {
      deps.execVerbs = (): DataPlaneVerb[] => [
        "hello",
        "version",
        "exec",
        "run",
        "export-plan",
        "export-read",
      ];
    }),
  ).toThrow("Exec verbs grant export to a class without the export grant");
});

// Kills: turning admission provider, deadline or commit failure into a fabricated refusal or opening the unit.
test.each(["provider", "deadline", "commit"])(
  "admission %s failure is internal",
  async (failure) => {
    await using f = setup(({ deps, scheduler }) => {
      if (failure === "provider")
        deps.admission.unmeasuredCommitmentsGiB = (): number => {
          throw new Error("snapshot failed");
        };
      if (failure === "deadline")
        deps.admission.selectSlot = (): string => {
          scheduler.time = 10;
          return "slot";
        };
    });
    using db = new Database(f.path);
    if (failure === "commit")
      db.run(`CREATE TRIGGER reject_grant BEFORE INSERT ON leases
    BEGIN SELECT RAISE(FAIL, 'failed grant'); END`);
    expect(await f.plane.acquire(f.auth({ ...acquireInput, waitMs: 10 }))).toEqual(internal);
    expect(f.started).toEqual([]);
    expect(db.query("SELECT kind FROM events").all()).toEqual([]);
  },
);

// Kills: counting only the lister (not restart itself) or moving lease expiry outside admission's shared store.
test("one store reconciles restart and cleans expiry transitions committed by admission", async () => {
  await using f = setup();
  expect(f.state.clockCalls).toBe(1);
  expect(f.state.restarts).toBe(1);
  const original = await acquire(f, { ...acquireInput, ttlS: 1 });
  f.state.now++;
  const response = data(await f.plane.acquire(f.auth(acquireInput)));
  expect(response).toMatchObject({ ok: false, reason: "ConcurrencyCap" });
  await Bun.sleep(0);
  expect(f.terminated).toEqual([[original.leaseId, "expired"]]);
  expect((await acquire(f)).leaseId).not.toBe(original.leaseId);
});

// Kills: cleaning before start settles or issuing a grant for a lease released during startup.
test("release during start does not let a unit survive", async () => {
  const gate = Promise.withResolvers<{ ok: true }>();
  const entered = Promise.withResolvers<string>();
  await using f = setup(({ deps }) => {
    deps.units.start = (lease): ReturnType<ControlUnits["start"]> => {
      entered.resolve(lease.leaseId);
      return gate.promise;
    };
  });
  const acquiring = f.plane.acquire(f.auth(acquireInput));
  const leaseId = await entered.promise;
  const releasing = f.plane.release(f.auth({ leaseId }));
  try {
    await Bun.sleep(0);
    expect(f.terminated).toEqual([]);
  } finally {
    gate.resolve({ ok: true });
  }
  expect(await acquiring).toEqual(internal);
  expect(data(await releasing)).toEqual({ released: true });
  expect(f.terminated).toEqual([[leaseId, "released"]]);
});

// Kills: recording a refusal without waking idle event streams, which would see it only on their next poll.
test("a refusal wakes an idle event stream without waiting for its poll", async () => {
  await using f = setup(({ deps }) => {
    deps.pollMs = 60_000;
    deps.admission.poolTotals.slots = 0;
  });
  const events = await stream(f);
  const next = events.next();
  const reply = data(await f.plane.acquire(f.auth(acquireInput)));
  expect(AcquireResponseSchema.parse(reply)).toMatchObject({ ok: false, reason: "ConcurrencyCap" });
  expect((await next).value).toMatchObject({ data: { type: "refuse", reason: "ConcurrencyCap" } });
  await events.return?.();
});
