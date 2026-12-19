import type { AdmissionCatalogue } from "../admission-catalogue.js";
import type { ControlPlaneDependencies } from "../control-plane/types.js";
import type { DataPlaneDependencies } from "../data-plane/types.js";
import type { NodeService, NodeServiceDependencies } from "./types.js";

import { createControlPlaneWithStore } from "../control-plane/compose.js";
import { handleDataPlane } from "../data-plane/index.js";
import { createDependencyCollection } from "../dependency-collection.js";
import { createNodeLogger } from "../lease-journal.js";
import { LeaseStore } from "../lease-store.js";
import { Activities } from "./activities.js";
import { createHandlers } from "./handlers.js";
import { createHealth, provisionableBackend } from "./health.js";
import { createLeaseStoreAdapter } from "./lease-store-adapter.js";
import { createObservations } from "./observations.js";
import { canProvision, resolveLeaseBackend, RuntimeRegistry } from "./runtime-registry.js";
import { parseWorkspaceReuse } from "./workspace-provision.js";

function serviceAdmission(deps: NodeServiceDependencies): ControlPlaneDependencies["admission"] {
  return {
    ...deps.admission,
    catalogue(): AdmissionCatalogue {
      const catalogue = deps.admission.catalogue();
      const classes = catalogue.classes.flatMap<AdmissionCatalogue["classes"][number]>((item) => {
        if (!canProvision(item.kind)) return [];
        const [first, ...rest] = item.flavours.filter((flavour) =>
          provisionableBackend(deps.resolveBackend(flavour, item.id)),
        );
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

function dataPlaneFlowLimits(
  deps: NodeServiceDependencies,
): Pick<
  DataPlaneDependencies,
  | "bodyBudgetBytes"
  | "bodyBudgetPerClientBytes"
  | "bodyMinBytesPerSecond"
  | "bodyRateGraceMs"
  | "readDeadlineMs"
> {
  return {
    ...(deps.bodyBudgetBytes === undefined ? {} : { bodyBudgetBytes: deps.bodyBudgetBytes }),
    ...(deps.bodyBudgetPerClientBytes === undefined
      ? {}
      : { bodyBudgetPerClientBytes: deps.bodyBudgetPerClientBytes }),
    ...(deps.bodyMinBytesPerSecond === undefined
      ? {}
      : { bodyMinBytesPerSecond: deps.bodyMinBytesPerSecond }),
    ...(deps.bodyRateGraceMs === undefined ? {} : { bodyRateGraceMs: deps.bodyRateGraceMs }),
    ...(deps.readDeadlineMs === undefined ? {} : { readDeadlineMs: deps.readDeadlineMs }),
  };
}

function openObservedStore(
  deps: NodeServiceDependencies,
  now: () => number,
): {
  logger: ReturnType<typeof createNodeLogger>;
  observations: ReturnType<typeof createObservations>;
  observed: { live?: ReadonlySet<string> };
  stateOpened: () => void;
  store: LeaseStore;
} {
  const observations = createObservations();
  const logger = createNodeLogger(
    deps.node,
    deps.onLog?.bind(deps),
    deps.onDiagnostic?.bind(deps),
    deps.onWorkspaceAdopt?.bind(deps),
  );
  const stateOpened = observations.start("stateOpen");
  const observed: { live?: ReadonlySet<string> } = {};
  const list = deps.liveLeaseIds?.bind(deps);
  const store = new LeaseStore(
    deps.databasePath,
    now,
    list === undefined
      ? undefined
      : (): ReadonlySet<string> => {
          observed.live = new Set(list());
          return observed.live;
        },
    (event) => {
      logger.event(event);
    },
  );
  return { logger, observations, observed, stateOpened, store };
}

function countOrphanUnits(
  live: ReadonlySet<string> | undefined,
  store: LeaseStore,
  observations: ReturnType<typeof createObservations>,
): void {
  for (const id of live ?? []) {
    if (store.lookupLease(id)?.state !== "active") observations.increment("orphanUnits");
  }
}

function currentEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * An absent registry entry is no proof an isolation unit is gone: without a backend lister,
 * production crash orphans keep their slots reserved.
 *
 * Owns restart, workspace recovery and shutdown for one node database. */
export async function createNodeService(deps: NodeServiceDependencies): Promise<NodeService> {
  const workspaceReuse = parseWorkspaceReuse(deps.workspaceReuse);
  const closing = new AbortController();
  const activities = new Activities();
  const admission = serviceAdmission(deps);
  const now = deps.epochSeconds ?? currentEpochSeconds;
  const { logger, observations, observed, stateOpened, store } = openObservedStore(deps, now);
  try {
    stateOpened();
    const collection = createDependencyCollection(
      store.dependencyCache.retention,
      deps.dependencyRetention,
      now,
      closing.signal,
    );
    const unconfirmed = new Set(
      store.unconfirmedUnitIds().filter((id) => observed.live?.has(id) ?? true),
    );
    const registry = new RuntimeRegistry(
      deps,
      store,
      unconfirmed,
      (id, reason) => {
        activities.abort(id, reason);
      },
      workspaceReuse,
      (lease, stopped) => {
        observations.cleanup(
          lease.pool,
          lease.slot,
          !stopped.cleaned || stopped.retire !== undefined,
        );
      },
      (event) => {
        logger.workspaceAdopt(event, now());
      },
    );
    const controlDeps = { ...deps, admission, units: registry.units };
    const {
      plane,
      transitions,
      catalogue,
      closed: controlClosed,
    } = createControlPlaneWithStore(controlDeps, store, logger);
    const data: DataPlaneDependencies = {
      node: deps.node,
      execTokenKey: new Uint8Array(deps.execTokenKey),
      now,
      hasMaintenanceGrant: deps.hasMaintenanceGrant.bind(deps),
      handlers: createHandlers(deps, store, registry, (event) => {
        logger.event(event);
        transitions([event]);
      }),
      observeRejection: (counter) => {
        observations.increment(counter);
      },
      leaseStore: createLeaseStoreAdapter(
        deps,
        store,
        registry,
        activities,
        transitions,
        closing.signal,
      ),
      ...dataPlaneFlowLimits(deps),
    };
    const recovered = observations.start("workspaceRecovery");
    await store.recoverWorkspaces((lease) => resolveLeaseBackend(deps, lease));
    recovered();
    countOrphanUnits(observed.live, store, observations);
    let closed: Promise<void> | undefined;
    async function close(): Promise<void> {
      const stopped = observations.start("shutdown");
      closing.abort();
      try {
        await plane.close();
        const [units] = await Promise.all([registry.close(), activities.close()]);
        store.recordStoppedUnits(units);
      } finally {
        await collection?.settled();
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
          } finally {
            done();
          }
        },
      },
      snapshot: () => observations.snapshot(),
      health: createHealth(
        () => catalogue.get(),
        deps.resolveBackend.bind(deps),
        controlClosed,
        store.probeState.bind(store),
      ),
      async handle(input): Promise<number> {
        const done = observations.start("request");
        try {
          return await handleDataPlane({ ...input, deps: data });
        } finally {
          done();
        }
      },
      ...(collection === undefined ? {} : { collectDependencies: collection.collect }),
      close: () => (closed ??= close()),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
