import type { AdmissionCatalogue } from "../admission-catalogue.js";
import type { ControlPlaneDependencies } from "../control-plane/types.js";
import type { ExecTimingSink } from "../data-plane/exec-timeline.js";
import type { DataPlaneDependencies } from "../data-plane/types.js";
import type { NodeCheckCache } from "./check-cache.js";
import type { ExecTimingsMode, NodeService, NodeServiceDependencies } from "./types.js";

import { scheduleContentCollection } from "../content-collection.js";
import { resolveContentCollectIntervalS } from "../content-config.js";
import { createControlPlaneWithStore } from "../control-plane/compose.js";
import { defaultUnconfirmedGraceS } from "../control-plane/leases.js";
import { handleDataPlane } from "../data-plane/index.js";
import { createDependencyCollection } from "../dependency-collection.js";
import { createNodeLogger } from "../lease-journal.js";
import { LeaseStore } from "../lease-store.js";
import { invalidConfiguration } from "../node-service-error.js";
import { resolveLeaseRetentionDays } from "../retention.js";
import { Activities } from "./activities.js";
import { parseCheckCache } from "./check-cache.js";
import { createHandlers } from "./handlers.js";
import { createHealth, type NodeHealth, provisionableBackend } from "./health.js";
import { createLeaseStoreAdapter } from "./lease-store-adapter.js";
import { createObservations, withContentPlacements } from "./observations.js";
import {
  backendServesKind,
  canProvision,
  resolveLeaseBackend,
  RuntimeRegistry,
} from "./runtime-registry.js";
import { unitInventory } from "./unit-inventory.js";
import { parseWorkspaceReuse } from "./workspace-provision.js";

function parseGitIn(value: unknown): boolean {
  if (value === undefined || value === "off") return false;
  if (value === "on") return true;
  throw invalidConfiguration("Invalid git-in mode");
}

function serviceAdmission(
  deps: NodeServiceDependencies,
  gitIn: boolean,
): ControlPlaneDependencies["admission"] {
  return {
    ...deps.admission,
    catalogue(): AdmissionCatalogue {
      const catalogue = deps.admission.catalogue();
      const classes = catalogue.classes.flatMap<AdmissionCatalogue["classes"][number]>((item) => {
        if (!canProvision(item.kind, gitIn)) return [];
        const [first, ...rest] = item.flavours.filter((flavour) => {
          const backend = deps.resolveBackend(flavour, item.id);
          return provisionableBackend(backend) && backendServesKind(backend, item.kind);
        });
        return first === undefined ? [] : [{ ...item, flavours: [first, ...rest] }];
      });
      return {
        ...catalogue,
        classes,
        flavours: catalogue.flavours.filter(({ flavour }) =>
          classes.some((item) => item.flavours.includes(flavour)),
        ),
      };
    },
  };
}

const requestLimitKeys = [
  "maxRequestsPerClient",
  "maxRequestsPerLease",
  "headerBudgetPerClientBytes",
] as const;
const inspectionLimitKeys = ["maxInspections", "maxInspectionsPerClient"] as const;
const flowLimitKeys = [
  ...requestLimitKeys,
  "bodyBudgetBytes",
  "bodyBudgetPerClientBytes",
  "bodyMinBytesPerSecond",
  "bodyRateGraceMs",
  "readDeadlineMs",
] as const;

function dataPlaneFlowLimits(
  deps: NodeServiceDependencies,
): Pick<DataPlaneDependencies, (typeof flowLimitKeys)[number]> {
  return Object.fromEntries(
    flowLimitKeys.flatMap((key) => (deps[key] === undefined ? [] : [[key, deps[key]]])),
  );
}

function checkLimits(
  deps: NodeServiceDependencies,
  keys: readonly ((typeof requestLimitKeys)[number] | (typeof inspectionLimitKeys)[number])[],
  message: string,
): void {
  for (const key of keys) {
    const limit = deps[key];
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0))
      throw invalidConfiguration(message);
  }
}

function parseExecTimings(value: unknown): ExecTimingsMode {
  if (value === undefined) return "off";
  if (value === "off" || value === "local" || value === "trailer") return value;
  throw invalidConfiguration("Invalid exec timings mode");
}

function openObservedStore(
  deps: NodeServiceDependencies,
  now: () => number,
): {
  logger: ReturnType<typeof createNodeLogger>;
  observations: ReturnType<typeof createObservations>;
  stateOpened: () => void;
  store: LeaseStore;
  checkCache: NodeCheckCache | undefined;
} {
  const cache = parseCheckCache(deps.checkCache);
  // Rejects an invalid mode before the store opens; the data plane reads it again for its sink.
  const observations = createObservations(
    parseExecTimings(deps.execTimings) !== "off",
    cache !== undefined,
  );
  const checkCache = cache && { cache, onShadow: observations.recordShadow.bind(observations) };
  const logger = createNodeLogger(
    deps.node,
    deps.onLog?.bind(deps),
    deps.onDiagnostic?.bind(deps),
    deps.onWorkspaceAdopt?.bind(deps),
  );
  const stateOpened = observations.start("stateOpen");
  const store = new LeaseStore(deps.databasePath, now, undefined, (event) => {
    logger.event(event);
  });
  return { logger, observations, stateOpened, store, checkCache };
}

function countOrphanUnits(
  live: ReadonlySet<string>,
  store: LeaseStore,
  observations: ReturnType<typeof createObservations>,
): void {
  for (const id of live) {
    if (store.lookupLease(id)?.state !== "active") observations.increment("orphanUnits");
  }
}

function currentEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function serviceLimits(deps: NodeServiceDependencies): {
  createSettleS: number;
  inventoryTimeoutMs: number;
} {
  checkLimits(deps, requestLimitKeys, "Invalid data-plane request limit");
  checkLimits(deps, inspectionLimitKeys, "Invalid workspace inspection limit");
  const createSettleS = deps.unconfirmedGraceS ?? defaultUnconfirmedGraceS;
  const inventoryTimeoutMs = deps.inventoryTimeoutMs ?? 35_000;
  if (
    !Number.isSafeInteger(createSettleS) ||
    createSettleS <= 0 ||
    !Number.isSafeInteger(inventoryTimeoutMs) ||
    inventoryTimeoutMs <= 0
  )
    throw invalidConfiguration("Invalid control-plane interval or page size");
  return { createSettleS, inventoryTimeoutMs };
}

async function reconcileStartup(
  inventory: ReturnType<typeof unitInventory>,
): Promise<ReadonlySet<string>> {
  const startupLive = new Set<string>();
  await inventory.reconcile(true, (live): void => {
    for (const id of live) startupLive.add(id);
  });
  return startupLive;
}

type Observed = Pick<ReturnType<typeof openObservedStore>, "logger" | "observations">;

function execTimingSink(
  deps: NodeServiceDependencies,
  { logger, observations }: Observed,
  now: () => number,
): Pick<DataPlaneDependencies, "execTimings"> {
  const mode = parseExecTimings(deps.execTimings);
  if (mode === "off") return {};
  const execTimings: ExecTimingSink = {
    now: deps.monotonicMs ?? ((): number => performance.now()),
    trailer: mode === "trailer",
    record(timing): void {
      observations.recordExec(timing);
      logger.exec(timing, now());
    },
  };
  return { execTimings };
}

function serviceDataPlane(
  deps: NodeServiceDependencies,
  store: LeaseStore,
  registry: RuntimeRegistry,
  context: Observed & {
    now: () => number;
    activities: Activities;
    signal: AbortSignal;
    transitions: ReturnType<typeof createControlPlaneWithStore>["transitions"];
    reclaimProofs: boolean;
  },
): DataPlaneDependencies {
  const { now, activities, signal, transitions, logger, observations } = context;
  return {
    node: deps.node,
    execTokenKey: new Uint8Array(deps.execTokenKey),
    now,
    hasMaintenanceGrant: deps.hasMaintenanceGrant.bind(deps),
    handlers: createHandlers(
      deps,
      store,
      registry,
      (event) => {
        logger.event(event);
        transitions([event]);
      },
      context.reclaimProofs,
    ),
    observeRejection: (counter): void => {
      observations.increment(counter);
    },
    leaseStore: createLeaseStoreAdapter(deps, store, registry, activities, transitions, signal),
    ...dataPlaneFlowLimits(deps),
    ...execTimingSink(deps, context, now),
  };
}

async function recoverServiceState(
  deps: NodeServiceDependencies,
  store: LeaseStore,
  observations: ReturnType<typeof openObservedStore>["observations"],
  context: {
    startupLive: ReadonlySet<string>;
    retentionDays: number | undefined;
    now: () => number;
    signal: AbortSignal;
  },
): Promise<void> {
  const { startupLive, retentionDays, now, signal } = context;
  const recovered = observations.start("workspaceRecovery");
  await store.recoverWorkspaces((lease) => resolveLeaseBackend(deps, lease));
  recovered();
  countOrphanUnits(startupLive, store, observations);
  if (retentionDays !== undefined) {
    await store.lifecycleRetention.prune(
      retentionDays,
      now(),
      (id) => startupLive.has(id),
      signal,
      true,
    );
  }
}

function serviceHealth(
  deps: NodeServiceDependencies,
  catalogue: () => AdmissionCatalogue,
  closed: AbortSignal,
  store: LeaseStore,
): () => Promise<NodeHealth> {
  // createNodeService has already refused an invalid git-in mode.
  return createHealth(
    catalogue,
    deps.resolveBackend.bind(deps),
    closed,
    store.probeState.bind(store),
    {
      gitIn: deps.gitIn === "on",
    },
  );
}

function contentCollection(
  deps: NodeServiceDependencies,
  intervalS: number | undefined,
  signal: AbortSignal,
): ReturnType<typeof scheduleContentCollection> | undefined {
  if (deps.contentStore === undefined || intervalS === undefined) return undefined;
  return scheduleContentCollection(deps.contentStore, intervalS, signal);
}

// A node without a content store ignores the interval, an invalid one included.
function contentCollectIntervalS(deps: NodeServiceDependencies): number | undefined {
  if (deps.contentStore === undefined) return undefined;
  return resolveContentCollectIntervalS(deps.contentCollectIntervalS);
}

/** Owns restart, workspace recovery and shutdown for one node database. */
export async function createNodeService(deps: NodeServiceDependencies): Promise<NodeService> {
  const workspaceReuse = parseWorkspaceReuse(deps.workspaceReuse);
  const retentionDays = resolveLeaseRetentionDays(deps.leaseRetentionDays);
  const contentIntervalS = contentCollectIntervalS(deps);
  const closing = new AbortController();
  const activities = new Activities();
  const admission = serviceAdmission(deps, parseGitIn(deps.gitIn));
  const now = deps.epochSeconds ?? currentEpochSeconds;
  const { createSettleS, inventoryTimeoutMs } = serviceLimits(deps);
  const { logger, observations, stateOpened, store, checkCache } = openObservedStore(deps, now);
  try {
    stateOpened();
    const inventory = unitInventory(deps, store, now, createSettleS, inventoryTimeoutMs);
    const startupLive = await reconcileStartup(inventory);
    const collection = createDependencyCollection(
      store.dependencyCache.retention,
      deps.dependencyRetention,
      now,
      closing.signal,
    );
    const registry = new RuntimeRegistry(
      deps,
      store,
      inventory.unconfirmed,
      activities.abort.bind(activities),
      workspaceReuse,
      (lease, stopped) => {
        observations.cleanup(lease.pool, lease.slot, stopped);
      },
      (event) => {
        logger.workspaceAdopt(event, now());
      },
      checkCache,
    );
    const controlDeps = { ...deps, admission, units: registry.units };
    const {
      plane,
      transitions,
      catalogue,
      wakeEvents,
      closed: controlClosed,
    } = createControlPlaneWithStore(controlDeps, store, logger, undefined, () =>
      inventory.reconcile(),
    );
    const data = serviceDataPlane(deps, store, registry, {
      now,
      activities,
      signal: closing.signal,
      transitions,
      logger,
      observations,
      reclaimProofs: retentionDays !== undefined,
    });
    await recoverServiceState(deps, store, observations, {
      startupLive,
      retentionDays,
      now,
      signal: closing.signal,
    });
    const content = contentCollection(deps, contentIntervalS, closing.signal);
    let closed: Promise<void> | undefined;
    let pruning: Promise<void> | undefined;
    async function prune(): Promise<void> {
      if (retentionDays === undefined || closing.signal.aborted) return;
      await (pruning ??= store.lifecycleRetention
        .prune(retentionDays, now(), (id) => activities.has(id), closing.signal)
        .finally(() => {
          wakeEvents();
          pruning = undefined;
        }));
    }
    async function close(): Promise<void> {
      const stopped = observations.start("shutdown");
      closing.abort();
      registry.endInspectionWaits();
      try {
        await plane.close();
        const [units] = await Promise.all([registry.close(), activities.close()]);
        store.recordStoppedUnits(units);
      } finally {
        await collection?.settled();
        await content?.settled();
        await pruning?.catch(() => undefined);
        store.close();
        stopped();
      }
    }
    return {
      control: {
        ...plane,
        async sweep(): Promise<void> {
          const done = observations.start("sweep");
          try {
            await plane.sweep();
            await prune();
          } finally {
            done();
          }
        },
      },
      snapshot: () =>
        withContentPlacements(observations.snapshot(), deps.contentStore?.placements()),
      health: serviceHealth(deps, () => catalogue.get(), controlClosed, store),
      async handle(input): Promise<number> {
        const done = observations.start("request");
        try {
          return await handleDataPlane({ ...input, deps: data });
        } finally {
          done();
        }
      },
      ...(collection === undefined ? {} : { collectDependencies: collection.collect }),
      close: (): Promise<void> => (closed ??= close()),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
