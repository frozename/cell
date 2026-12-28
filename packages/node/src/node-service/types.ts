import type { DataPlaneVerb, Flavour, Toolchains } from "@cell/contract";
import type { IsolationBackend, IsolationLeaseOptions, PrepareNetwork } from "@cell/executor";

import type { ClientContentStore } from "../content-store.js";
import type {
  ControlPlane,
  ControlPlaneDependencies,
  ControlUnitLease,
} from "../control-plane/types.js";
import type { DataPlaneDependencies, HandleDataPlaneInput } from "../data-plane/types.js";
import type {
  DependencyCollectionOptions,
  DependencyCollectionResult,
  DependencyRetentionOwner,
} from "../dependency-collection.js";
import type { WorkspaceRetentionPolicy } from "../workspace-gc.js";
import type { NodeHealth } from "./health.js";
import type { NodeSnapshot } from "./observations.js";
import type { WorkspaceAdoptEvent, WorkspaceReuseStorageGate } from "./workspace-adopt.js";
import type { WorkspaceReuse } from "./workspace-provision.js";

export type NodeServiceDataPlaneConfig = {
  /** Absolute sandbox path and toolchains verified inside the selected backend. */
  readonly root: string;
  readonly toolchains: Toolchains;
  readonly implementedVerbs: readonly DataPlaneVerb[];
  readonly prepareNetwork?: PrepareNetwork;
  readonly transferMaxBytes?: number;
};

/** `off` records nothing; `local` feeds `onLog` and `snapshot().exec`; `trailer` adds the RC trailer field. */
export type ExecTimingsMode = "off" | "local" | "trailer";

export type InventoryDiagnostic = {
  readonly kind: "inventory-backend-unresolved";
  readonly leaseId: string;
  readonly reason: "missing-admission" | "backend-unresolved";
};

export type NodeServiceDependencies = Omit<ControlPlaneDependencies, "units"> & {
  /** Positive integer days; falls back to CELL_LEASE_RETENTION_DAYS, otherwise off. */
  readonly leaseRetentionDays?: number;
  /** Optional authoritative inventory override for startup and sweeps. */
  liveLeaseIds?: () => ReadonlySet<string>;
  /**
   * Per-backend bound for live-unit discovery. The default leaves a small grace over
   * backend management timeouts; expiry and teardown never wait beyond it.
   */
  readonly inventoryTimeoutMs?: number;
  /** Optional inventory-only sink; control-plane diagnostics keep their original event set. */
  readonly onInventoryDiagnostic?: (diagnostic: InventoryDiagnostic) => void;
  /**
   * Resolve the original storage owner, including for recovery and GC of older grants.
   * Readiness treats object identity as backend identity: return the same object while the
   * mechanism is unchanged; a replacement object neither shares nor inherits probe state.
   */
  resolveBackend(flavour: Flavour, classId: string): IsolationBackend | undefined;
  describeDataPlane(flavour: Flavour, classId: string): NodeServiceDataPlaneConfig;
  hasMaintenanceGrant(clientId: string): boolean;
  readonly allowedEnv: ReadonlySet<string>;
  readonly workspaceRetention: WorkspaceRetentionPolicy;
  /** Opt in only for an isolated dependency storage owner using this database. */
  readonly dependencyRetention?: DependencyRetentionOwner;
  runtimeOptions?(
    lease: ControlUnitLease,
  ): Pick<IsolationLeaseOptions, "image" | "workspaceStorageRemaining">;
  /**
   * Cross-lease workspace reuse, default off. `revalidate-only` records the
   * donor verdict without adopting; `on` adopts after a clean or drift verdict
   * and quarantines tainted or unproven donors.
   */
  readonly workspaceReuse?: WorkspaceReuse;
  /** Storage isolation gate for reuse (#151); absent means report mode, reuse allowed. */
  readonly workspaceReuseStorage?: WorkspaceReuseStorageGate;
  /**
   * Workspace inspections the node runs at once: those of sync plans and of shadowed checks, and
   * the revalidations of retained workspaces. Further ones wait. A positive integer; the default
   * is 8.
   */
  readonly maxInspections?: number;
  /** The same limit for one client's leases. The default is 4. */
  readonly maxInspectionsPerClient?: number;
  /**
   * Per-client content store, default off. When set, sync-plan omits from `need` every file whose
   * digest the same client's store already holds and the node supplies it; uploaded files are
   * stored for the client's later leases. Absent, every transfer is exactly as without it.
   * Nothing collects unless the embedder calls the store's collect(), sets
   * `contentCollectIntervalS` or opens the store with a size cap.
   */
  readonly contentStore?: ClientContentStore;
  /**
   * Positive integer seconds, at most 2147483 (about 24.8 days), between automatic, bounded
   * collections of `contentStore`'s unreferenced blobs, skipped while any sync apply is in its busy window. Falls back to
   * CELL_CONTENT_COLLECT_INTERVAL_S; unset, the node never collects on its own. Ignored without a
   * `contentStore`, an invalid value included.
   */
  readonly contentCollectIntervalS?: number;
  /** Node-internal adoption telemetry; never a lease event or wire event. */
  readonly onWorkspaceAdopt?: (event: WorkspaceAdoptEvent) => void;
  /**
   * Diagnostic per-phase exec timings, default `off`. `trailer` appends them to every RC trailer
   * (sandbox-v1 §4.4); enable it only once every client parses that field.
   */
  readonly execTimings?: ExecTimingsMode;
  /**
   * The `git-in` import, default `off`. `on` provisions terminal and scratch leases, whose
   * workspace arrives only through git-in, and serves git-in for a lease whose backend unit offers
   * a hardened importer; without one the verb stays unimplemented.
   */
  readonly gitIn?: "off" | "on";
  /**
   * Shadow run of the in-memory check-result cache, default off. Every check still runs; one whose
   * inputs match an earlier pass is compared with it and counted in `snapshot().checkCache`. The
   * limits are positive integers and bound one cache shared by the node's check leases. No cached
   * result is ever served.
   */
  readonly checkCache?: {
    readonly mode: "shadow";
    readonly maxEntries: number;
    readonly maxBytes: number;
  };
  /** Monotonic milliseconds for exec timings; defaults to `performance.now`. Tests inject it. */
  readonly monotonicMs?: () => number;
} & Pick<
    DataPlaneDependencies,
    | "maxRequestsPerClient"
    | "maxRequestsPerLease"
    | "headerBudgetPerClientBytes"
    | "bodyBudgetBytes"
    | "bodyBudgetPerClientBytes"
    | "bodyMinBytesPerSecond"
    | "bodyRateGraceMs"
    | "readDeadlineMs"
  >;

export type NodeService = {
  readonly control: ControlPlane;
  /** Process-local, cumulative observations. Scraping does not probe or reset them. */
  snapshot(): NodeSnapshot;
  /** Advisory readiness and liveness; this does not gate requests. */
  health(): Promise<NodeHealth>;
  /** Until runtime rehydration lands, a restored workspace alone cannot serve probe or workspace operations. */
  handle(input: Omit<HandleDataPlaneInput, "deps">): Promise<number>;
  /** Manual and opt-in: nothing collects unless the embedder calls this. */
  readonly collectDependencies?: (
    minimumAgeS: number,
    options?: DependencyCollectionOptions,
  ) => Promise<DependencyCollectionResult>;
  close(): Promise<void>;
};
