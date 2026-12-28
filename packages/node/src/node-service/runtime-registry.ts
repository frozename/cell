import type { Flavour, SandboxKind } from "@cell/contract";
import type { IsolationBackend, LeaseState, PrepareNetwork } from "@cell/executor";

import { InputSlots, LeaseRuntime, TupleLocks } from "@cell/executor";
import { randomBytes } from "node:crypto";

import type { ControlUnitLease, ControlUnits } from "../control-plane/types.js";
import type { StoredLease } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { NodeCheckCache } from "./check-cache.js";
import type { NodeServiceDependencies } from "./types.js";
import type { WorkspaceAdoptEvent } from "./workspace-adopt.js";

import { type LeaseContentStore, leaseContentStore } from "../content-lease.js";
import { defaultUnconfirmedGraceS } from "../control-plane/leases.js";
import { isCredentialValue } from "../credentials.js";
import { reserveSupplied } from "../data-plane/body-budget.js";
import { createWorkspacePublisher } from "../workspace-state.js";
import { leaseCheckCache } from "./check-cache.js";
import { InspectionGate } from "./inspection-gate.js";
import { provisionWorkspace, type WorkspaceReuse } from "./workspace-provision.js";

/** `start` has already proven the backend provisions workspaces; this narrows the type only. */
function requireBackendWorkspace(
  backend: IsolationBackend,
): (id: string, slot?: string) => Promise<string> {
  if (backend.createWorkspace === undefined)
    throw new Error("workspace provisioning is unavailable");
  return async (id: string, slot?: string): Promise<string> => {
    if (backend.createWorkspace === undefined)
      throw new Error("workspace provisioning is unavailable");
    return await backend.createWorkspace(id, slot);
  };
}

/** Terminal and scratch workspaces arrive only through git-in, so they need it on. */
export function canProvision(kind: SandboxKind, gitIn: boolean): boolean {
  if (kind === "terminal" || kind === "scratch") return gitIn;
  return kind === "check" || kind === "build" || kind === "eval" || kind === "macos-ui";
}

/** A kind whose workspace arrives only through git-in needs a backend whose units import. */
export function backendServesKind(backend: IsolationBackend, kind: SandboxKind): boolean {
  if (kind !== "terminal" && kind !== "scratch") return true;
  return backend.offersGitImport?.(kind) === true;
}

const longestTimerMs = 2 ** 31 - 1;

type Termination = Parameters<ControlUnits["terminate"]>[1];
type Stopped = Awaited<ReturnType<ControlUnits["terminate"]>>;
type Entry = { runtime: LeaseRuntime; retire?: string; content?: LeaseContentStore };
type AbortActivities = (id: string, reason: "preempted" | "lease_invalid") => void;
type ObserveStop = (lease: StoredLease, stopped: Stopped) => void;

export function resolveLeaseBackend(
  deps: NodeServiceDependencies,
  lease: StoredLease,
): IsolationBackend | undefined {
  const { admission } = lease;
  return admission === undefined ? undefined : deps.resolveBackend(admission.flavour, lease.class);
}

/**
 * How long a starting lease may wait to have a retained workspace inspected. Its grant is not bound
 * to its exec verbs yet and is released at `unconfirmedGraceS`; reuse saves a transfer at most, so
 * three quarters of that time are left to start with a fresh workspace instead.
 */
function reuseWaitMs({
  unconfirmedGraceS = defaultUnconfirmedGraceS,
}: NodeServiceDependencies): number {
  return Math.min(unconfirmedGraceS * 250, longestTimerMs);
}

export class RuntimeRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly locks = new TupleLocks();
  private readonly slots = new InputSlots();
  private readonly inspections: InspectionGate;
  /** Leases whose workspace is being provisioned; ending one stops its wait for an inspection. */
  private readonly provisioning = new Map<string, AbortController>();
  private readonly closing = new AbortController();
  private readonly publish: ReturnType<typeof createWorkspacePublisher>;

  private readonly deps: NodeServiceDependencies;
  private readonly store: LeaseStore;
  private readonly unconfirmed: ReadonlySet<string>;
  private readonly abort: AbortActivities;
  private readonly workspaceReuse: WorkspaceReuse;
  private readonly observeStop: ObserveStop;
  private readonly onWorkspaceAdopt: (event: WorkspaceAdoptEvent) => void;
  private readonly checkCache: NodeCheckCache | undefined;

  constructor(
    deps: NodeServiceDependencies,
    store: LeaseStore,
    unconfirmed: ReadonlySet<string>,
    abort: AbortActivities,
    workspaceReuse: WorkspaceReuse,
    observeStop: ObserveStop = (): void => undefined,
    onWorkspaceAdopt: (event: WorkspaceAdoptEvent) => void = (): void => undefined,
    checkCache?: NodeCheckCache,
  ) {
    this.deps = deps;
    this.store = store;
    this.unconfirmed = unconfirmed;
    this.abort = abort;
    this.workspaceReuse = workspaceReuse;
    this.observeStop = observeStop;
    this.onWorkspaceAdopt = onWorkspaceAdopt;
    this.checkCache = checkCache;
    this.publish = createWorkspacePublisher(store);
    this.inspections = new InspectionGate(deps);
  }

  get(id: string): LeaseRuntime | undefined {
    return this.entries.get(id)?.runtime;
  }

  private state(id: string): LeaseState {
    const row = this.store.lookupLease(id);
    return row === null
      ? { state: "expired", expiresAt: 0 }
      : {
          state: row.state,
          expiresAt: row.expiresAtS * 1000,
        };
  }

  private prepareNetwork(flavour: Flavour, classId: string): PrepareNetwork {
    return this.deps.describeDataPlane(flavour, classId).prepareNetwork === "registry" &&
      this.deps.admission.catalogue().classes.find((item) => item.id === classId)?.network
        .prepare === "registry"
      ? "registry"
      : "none";
  }

  /**
   * Runs `provision` with the signal that ends its wait for an inspection: when the lease ends
   * before it has a runtime, when the service closes, or once the lease has waited long enough.
   */
  private async provision<T>(
    leaseId: string,
    provision: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ending = new AbortController();
    this.provisioning.set(leaseId, ending);
    try {
      const patience = AbortSignal.timeout(reuseWaitMs(this.deps));
      return await provision(AbortSignal.any([ending.signal, this.closing.signal, patience]));
    } finally {
      this.provisioning.delete(leaseId);
    }
  }

  private async start(lease: ControlUnitLease): ReturnType<ControlUnits["start"]> {
    const { leaseId, kind, limits, flavour, class: classId } = lease;
    const backend = this.deps.resolveBackend(flavour, classId);
    if (
      !canProvision(kind, this.deps.gitIn === "on") ||
      backend?.createWorkspace === undefined ||
      backend.createLease === undefined ||
      !backendServesKind(backend, kind)
    ) {
      return { ok: false } as const;
    }
    const options = this.deps.runtimeOptions?.(lease);
    const inspectionSlot = this.inspections.slotFor(lease.client);
    const provisioned = await this.provision(leaseId, (signal) =>
      provisionWorkspace(
        {
          createWorkspace: (id: string, slot?: string): Promise<string> =>
            requireBackendWorkspace(backend)(id, slot),
          setOwned: this.store.workspaceGc.setOwned.bind(this.store.workspaceGc),
          reuse: this.workspaceReuse,
          backend,
          reuseStore:
            this.workspaceReuse === "off"
              ? undefined
              : this.store.workspaceReuse({ retainS: this.deps.workspaceRetention.retainS }),
          workspaces: this.store,
          reuseStorage: this.deps.workspaceReuseStorage,
          workspaceStorageRemaining: options?.workspaceStorageRemaining,
          onWorkspaceAdopt: this.onWorkspaceAdopt,
          inspecting: (inspect) => inspectionSlot(signal, inspect),
        },
        lease,
      ),
    );
    if (provisioned === undefined) return { ok: false } as const;
    const content =
      this.deps.contentStore === undefined
        ? undefined
        : leaseContentStore(this.deps.contentStore, lease.client, kind, leaseId, (bytes) =>
            reserveSupplied(
              leaseId,
              lease.client,
              bytes,
              this.deps.bodyBudgetBytes,
              this.deps.bodyBudgetPerClientBytes,
            ),
          );
    const entry: Entry = {
      ...(content === undefined ? {} : { content }),
      runtime: new LeaseRuntime({
        ...options,
        backend,
        leaseId,
        workspaceRoot: provisioned.workspaceRoot,
        kind,
        limits,
        workspace:
          provisioned.origin === "restored"
            ? {
                origin: "restored",
                manifest: provisioned.manifest,
                ready: provisioned.ready,
              }
            : { origin: "fresh" },
        dependencyCache: {
          client: lease.client,
          store: this.store.dependencyCache,
          locks: this.locks,
          slots: this.slots,
          prepareNetwork: this.prepareNetwork(flavour, classId),
        },
        ...(content === undefined ? {} : { content }),
        ...leaseCheckCache(this.deps, this.checkCache, lease, options?.image, inspectionSlot),
        inspectionSlot,
        publish: this.publish,
        beforeMutation: this.store.markWorkspaceUnready.bind(this.store),
        beforeUnitReplacement: this.store.markUnitReplacement.bind(this.store, leaseId),
        leaseState: () => this.state(leaseId),
        now: (): number =>
          this.deps.epochSeconds === undefined ? Date.now() : this.deps.epochSeconds() * 1000,
        nextId: (): string => randomBytes(16).toString("hex"),
        allowedEnv: this.deps.allowedEnv,
        isCredentialValue,
        onRetire: (reason): void => {
          entry.retire = reason;
        },
      }),
    };
    this.entries.set(leaseId, entry);
    const started = await entry.runtime.start();
    return { ok: started.ok };
  }

  private async terminate(id: string, reason: Termination): ReturnType<ControlUnits["terminate"]> {
    const entry = this.entries.get(id);
    // Before the runtime, whose termination waits for the operation that records content.
    entry?.content?.stop();
    const stopping = entry?.runtime.terminate(reason);
    this.abort(id, reason === "preempted" ? "preempted" : "lease_invalid");
    await stopping;
    await this.releaseContent(entry);
    if (entry === undefined) {
      if (this.unconfirmed.has(id)) await this.discardUnused(id);
      return { cleaned: !this.unconfirmed.has(id) };
    }
    const cleaned = !entry.runtime.isCleanupUnproven();
    if (cleaned) {
      // Unit removal alone cannot resolve a retired slot's unproven prepare work.
      if (entry.retire === undefined) this.store.dependencyCache.retention.clearLeasePins(id);
      this.entries.delete(id);
    }
    return { cleaned, ...(entry.retire === undefined ? {} : { retire: entry.retire }) };
  }

  /**
   * A lease a prior process acquired has no runtime here, so nothing else tells its backend that
   * it ended. The backend drops the record that keeps a lease with no unit listed; a unit stays,
   * and the inventory frees the slot once nothing is listed. An active lease keeps its record.
   */
  private async discardUnused(id: string): Promise<void> {
    try {
      const lease = this.store.lookupLease(id);
      if (lease === null || lease.state === "active") return;
      await resolveLeaseBackend(this.deps, lease)?.discardUnusedLease?.(id);
    } catch {
      // The record stays and the row cleanup-pending; the next sweep's terminate retries.
    }
  }

  // A stopped runtime plans and applies nothing more, so its holds only keep garbage alive.
  private async releaseContent(entry: Entry | undefined): Promise<void> {
    try {
      await entry?.content?.close();
    } catch {
      // An unreleased hold only delays collection until the store is next opened.
    }
  }

  private observeTermination(id: string, stopped: Stopped): void {
    try {
      const lease = this.store.lookupLease(id);
      if (lease !== null) this.observeStop(lease, stopped);
    } catch {
      // Neither unreadable lease metadata nor telemetry failures can undo termination.
    }
  }

  readonly units: ControlUnits = {
    start: (lease) => this.start(lease),
    ending: (id) => this.provisioning.get(id)?.abort(),
    terminate: async (id, reason) => {
      let stopped: Stopped = { cleaned: false };
      try {
        stopped = await this.terminate(id, reason);
        return stopped;
      } finally {
        this.observeTermination(id, stopped);
      }
    },
  };

  /** Lets no lease wait for an inspection before it starts, so a closing service need not either. */
  endInspectionWaits(): void {
    this.closing.abort();
  }

  async close(): Promise<(Stopped & { id: string })[]> {
    return await Promise.all(
      [...this.entries.keys()].map(async (id) => {
        const stopped = await this.units
          .terminate(id, "released")
          .catch(() => ({ cleaned: false }));
        return { id, ...stopped };
      }),
    );
  }
}
