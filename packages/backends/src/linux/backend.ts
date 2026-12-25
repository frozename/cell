import type { Resources, SandboxKind } from "@cell/contract";
import type {
  ExecSignal,
  IsolationBackend,
  IsolationLeaseOptions,
  IsolationUnit,
  WorkspaceAdoptionAttempt,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
  WorkspaceTreeUsage,
} from "@cell/executor";

import { needsWholeUnit, revalidateThenAdopt, SyncUnavailable } from "@cell/executor";
import { join } from "node:path";

import type { LinuxDependencyRetention } from "./dependency-retention.js";
import type { ExecutionArgs } from "./execution.js";
import type { GitBundleImporter } from "./git-import.js";
import type { HelperLauncher, HelperRuntime } from "./helper-launcher.js";
import type { InvocationCgroupOptions } from "./invocation-cgroup.js";
import type { InvocationState } from "./invocation-state.js";
import type { RuntimeDialect } from "./runtime-dialect.js";
import type {
  CreateUnitArgs,
  InvocationStopResult,
  LinuxBackendOptions,
  LinuxBackendProbe,
  SpawnInArgs,
  StorageIsolation,
} from "./types.js";

import { resolveBackendSettings, TIMEOUT_MS } from "./backend-options.js";
import { ContainerLifecycle } from "./container.js";
import { configuredCacheRoot } from "./dependency-cache.js";
import { LinuxDependencies } from "./dependency-preparer.js";
import {
  composeRemainingStorage,
  exceedsDiskBudget,
  leaseDiskBudget,
  type LeaseDiskBudget,
  slotQuotaMatchesBudget,
  slotQuotaSaturated,
  withDiskBudgetRefresh,
} from "./disk-quota.js";
import { ExecEnvSweep, type ScheduleEnvSweep } from "./exec-env-file.js";
import { LinuxExecutions } from "./executions.js";
import { FirstUse } from "./first-use.js";
import { DEFAULT_GIT_IMPORT_CONCURRENCY, GitImportGate } from "./git-import-gate.js";
import { InvocationBoundary, placementBudgetFromEnv } from "./invocation-boundary.js";
import { InvocationCgroup } from "./invocation-cgroup.js";
import { type InvocationProbe, probeInvocationBoundary } from "./invocation-probe.js";
import { leaseHandle } from "./lease.js";
import { listLiveLeaseIds } from "./live-lease-ids.js";
import { podmanEngine } from "./podman-dialect.js";
import { LinuxProbe } from "./probe.js";
import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  type StreamingCommandResult,
} from "./process.js";
import { reapTimingsFromEnv } from "./reap-timings.js";
import {
  defaultStorageProber,
  type SlotProjectQuota,
  type StorageProber,
} from "./storage-limit.js";
import { LeaseTeardown } from "./teardown.js";
import { UncreatedLeases } from "./uncreated-leases.js";
import {
  assertValidExecId,
  confinedWorkspace,
  isDigestImage,
  makeWorkspaceDirectory,
  safeLeaseName,
} from "./validation.js";
import { linuxWorkspaceApplier, WorkspaceBatchGate } from "./workspace-applier.js";
import { type MoveRunner, runMoveProcess } from "./workspace-move-process.js";
import { WorkspaceRemoval } from "./workspace-removal.js";
import { revalidateAndAdoptTree } from "./workspace-revalidate-adopt.js";
import { WorkspaceRevalidator } from "./workspace-revalidate.js";
import {
  adoptWorkspaceTree,
  forgetUnlessQuarantined,
  proveWorkspaceReclaim,
  reclaimStaleSlotBinding,
  removeQuarantinedTreeAction,
} from "./workspace-slot-adoption.js";
import {
  bindLeaseSlot,
  slotWorkspacePath,
  workspaceRemovalLayout,
} from "./workspace-slot-bindings.js";
import { WorkspaceSlots } from "./workspace-slots.js";

export interface LinuxBackendInternals {
  readonly invocationGateSupported?: boolean;
  readonly invocationProc?: Pick<InvocationCgroupOptions, "readText" | "listProc" | "listDir">;
  readonly helperRuntime?: HelperRuntime;
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
  /** Runs tree move helpers; defaults to a process-group runner unless `run` is injected. */
  readonly runMove?: MoveRunner;
  readonly storageProber?: StorageProber;
  readonly scheduleEnvSweep?: ScheduleEnvSweep;
  /**
   * Replaces the container engine dialect the lease lifecycle and the probe would get from the
   * backend's options. Fetch units and git-in import containers keep the options' own dialect,
   * which then hears of no probe.
   */
  readonly dialect?: RuntimeDialect;
}

/** Rootless Podman backend with one fresh container per lease. */
export class LinuxContainerBackend implements IsolationBackend {
  readonly flavour = "linux-container" as const;
  private readonly invocationBoundary: InvocationBoundary;
  private readonly root: string;
  private readonly workspaceRoot: string;
  private readonly dependencyRoot: string;
  private readonly images: ReadonlySet<string>;
  private readonly podmanPath: string;
  private readonly childEnvironment: Readonly<Record<string, string>>;
  private readonly serviceUid: number;
  private readonly serviceGid: number;
  private readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  private readonly cgroupParentSlice: string | undefined;
  private readonly idSource: () => string;
  private readonly probeInfoTimeoutMs: number;
  private readonly workspaceStagingTimeoutMs: number;
  private readonly workspaceInspectionTimeoutMs: number;
  private readonly lazyLeaseContainer: boolean;
  private readonly execSignals: boolean;
  private readonly gitImport: boolean;
  private readonly gitImportGate: GitImportGate;
  private readonly kinds = new Map<string, SandboxKind>();
  /** Per-lease disk budgets, kept so a direct invocation can report a breach after it exits. */
  private readonly diskBudgets = new Map<string, LeaseDiskBudget>();
  private readonly suspended = new Set<string>();
  private readonly managedViews = new Map<string, Set<string>>();
  private readonly dependencies: LinuxDependencies;
  private readonly retiredLeases = new Set<string>();
  private readonly invocations = new Map<string, Map<string, InvocationState>>();
  private readonly teardown = new LeaseTeardown();
  private readonly workspaceGate = new WorkspaceBatchGate();
  private readonly workspaceRemoval: WorkspaceRemoval;
  private readonly workspaceRevalidator: WorkspaceRevalidator;
  private readonly helperLauncher: HelperLauncher;
  private readonly lifecycle: ContainerLifecycle;
  private readonly executions: LinuxExecutions;
  private readonly firstUse: FirstUse;
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly storageRoot: string;
  private readonly runRoot: string;
  private readonly dependencyCacheRoot: string;
  private readonly storageIsolation: StorageIsolation;
  private readonly storageProber: StorageProber;
  private readonly slots: WorkspaceSlots | undefined;
  private readonly execEnvDir: string;
  private readonly envSweep: ExecEnvSweep;
  private readonly uncreatedLeases: UncreatedLeases;

  constructor(options: LinuxBackendOptions, internals: LinuxBackendInternals = {}) {
    const settings = resolveBackendSettings(options, internals.helperRuntime);
    this.root = settings.root;
    this.workspaceRoot = settings.workspaceRoot;
    this.dependencyRoot = settings.dependencyRoot;
    this.images = settings.images;
    this.podmanPath = settings.podmanPath;
    this.childEnvironment = settings.childEnvironment;
    this.serviceUid = settings.serviceUid;
    this.serviceGid = settings.serviceGid;
    this.identityProvider = settings.identityProvider;
    this.cgroupParentSlice = settings.cgroupParentSlice;
    this.idSource = settings.idSource;
    this.probeInfoTimeoutMs = settings.probeInfoTimeoutMs;
    this.workspaceStagingTimeoutMs = settings.workspaceStagingTimeoutMs;
    this.workspaceInspectionTimeoutMs = settings.workspaceInspectionTimeoutMs;
    this.helperLauncher = settings.helperLauncher;
    this.lazyLeaseContainer = options.lazyLeaseContainer === true;
    this.execSignals = options.execSignals === true;
    this.gitImport = options.gitImport === true;
    this.storageIsolation = settings.storageIsolation;
    this.storageProber = internals.storageProber ?? defaultStorageProber;
    this.storageRoot = settings.storageRoot;
    this.runRoot = settings.runRoot;
    this.execEnvDir = settings.execEnvDir;
    this.envSweep = new ExecEnvSweep(this.root, this.execEnvDir, internals.scheduleEnvSweep);
    this.run = internals.run ?? runPodmanProcess;
    this.uncreatedLeases = new UncreatedLeases(this.root);
    this.workspaceRemoval = new WorkspaceRemoval(
      this.workspaceRoot,
      this.helperLauncher,
      (argv) => this.base(argv),
      this.run,
      options.workspaceGcTimeoutMs,
      internals.runMove ?? (internals.run === undefined ? runMoveProcess : undefined),
      workspaceRemovalLayout(() => this.slots, this.workspaceRoot),
    );
    // The slot pool is built after the removal machinery so a legacy bindings record — one
    // written before holds existed — can migrate on read: a binding whose lease has a tree
    // parked under quarantine becomes a hold on that lease's slot, fail-closed when the
    // quarantine state cannot be read.
    this.slots =
      options.workspaceSlots === undefined
        ? undefined
        : new WorkspaceSlots(this.workspaceRoot, options.workspaceSlots, {
            quarantined: (leaseId): Promise<boolean> =>
              this.workspaceRemoval.hasQuarantinedTree(leaseId),
          });
    this.workspaceRevalidator = new WorkspaceRevalidator(
      this.workspaceRoot,
      this.helperLauncher,
      (argv) => this.base(argv),
      this.run,
      (leaseId) => this.workspaceRemoval.markerParent(leaseId),
      this.workspaceInspectionTimeoutMs,
      (leaseId) => slotWorkspacePath(this.slots, this.workspaceRoot, leaseId),
    );
    this.dependencyCacheRoot = configuredCacheRoot(this.root, options);
    const engine = podmanEngine(options, this.root);
    this.gitImportGate = new GitImportGate(
      options.gitImportConcurrency ?? DEFAULT_GIT_IMPORT_CONCURRENCY,
      engine.gitImport,
    );
    const management = { base: this.base.bind(this), run: this.run };
    this.dependencies = new LinuxDependencies(this.root, options, this.storageRoot, {
      ...management,
      launcher: this.helperLauncher,
      fetchEngine: engine.fetch,
    });
    this.invocationBoundary = new InvocationBoundary(
      management,
      new InvocationCgroup({
        ...management,
        freezeKill: options.invocationFreezeKill === true,
        memoryPeak: options.invocationMemoryPeak === true,
        ...internals.invocationProc,
      }),
      placementBudgetFromEnv(),
    );
    this.lifecycle = new ContainerLifecycle({
      invocationBoundary: this.invocationBoundary,
      base: (argv: readonly string[], extras?: Partial<CommandRequest>): CommandRequest =>
        this.base(argv, extras),
      run: this.run,
      dialect: internals.dialect ?? engine.dialect,
      dependencyRoot: this.dependencyRoot,
      cgroupParentSlice: this.cgroupParentSlice,
      kinds: this.kinds,
      invocations: this.invocations,
      retiredLeases: this.retiredLeases,
      suspended: this.suspended,
      managedViews: this.managedViews,
      teardown: this.teardown,
      workspaceGate: this.workspaceGate,
      cancelWorkspaceBatch: (leaseId: string): Promise<void> => this.cancelWorkspaceBatch(leaseId),
      reapTimings: reapTimingsFromEnv(),
      uncreatedLeases: this.uncreatedLeases,
    });
    this.lifecycle.invocationGateSupported = internals.invocationGateSupported ?? false;
    this.firstUse = new FirstUse(
      this.lifecycle,
      (leaseId) => this.releaseUnit(leaseId),
      this.uncreatedLeases,
    );
    this.executions = new LinuxExecutions({
      invocationBoundary: this.invocationBoundary,
      lifecycle: this.lifecycle,
      invocations: this.invocations,
      gate: this.workspaceGate,
      root: this.root,
      execEnvDir: settings.execEnvDir,
      childEnvironment: this.childEnvironment,
      envAllowlist: settings.envAllowlist,
      signallable: this.execSignals,
      base: (argv): CommandRequest => this.base(argv),
      run: this.run,
      workspaceQuotaBreached: (leaseId, budget, code): Promise<boolean> =>
        this.workspaceQuotaBreached(leaseId, budget, code),
    });
  }

  /**
   * The importer runs its own short-lived container, never the lease's, with the lease's image
   * and the backend's engine options, behind the backend-wide import bound.
   */
  private gitImporter(image: string): Pick<GitBundleImporter, "import"> {
    return this.gitImportGate.importer({
      podman: this.base([]).argv,
      podmanEnv: this.childEnvironment,
      image,
    });
  }

  offersGitImport(kind: SandboxKind): boolean {
    return this.gitImport && (kind === "terminal" || kind === "scratch");
  }

  private base(argv: readonly string[], extras: Partial<CommandRequest> = {}): CommandRequest {
    return {
      argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
      env: this.childEnvironment,
      timeoutMs: TIMEOUT_MS.management,
      ...extras,
    };
  }

  readonly listLiveLeaseIds = (): Promise<ReadonlySet<string>> =>
    listLiveLeaseIds(this.run, this.base.bind(this), this.uncreatedLeases);

  /** Set only when `dependencyRetention` is configured. */
  get dependencyRetention(): LinuxDependencyRetention | undefined {
    return this.dependencies.retention;
  }

  readonly reclaimOrphanedUnits = (): Promise<void> =>
    this.dependencies.reclaimOrphanedUnits((name) => this.lifecycle.removeOrphanFetchUnit(name));

  readonly discardUnusedLease = async (leaseId: string): Promise<void> => {
    safeLeaseName(leaseId);
    // A lease registered here is released through its unit, whose release clears the mark.
    if (this.lifecycle.currentGeneration(leaseId) !== undefined) return;
    await this.uncreatedLeases.clear(leaseId);
  };

  async probe(): Promise<LinuxBackendProbe> {
    // Every start-up probes the backend, including one with no leases to reclaim.
    this.envSweep.start();
    return await new LinuxProbe({
      images: this.images,
      run: this.run,
      base: this.base.bind(this),
      storageRoot: this.storageRoot,
      runRoot: this.runRoot,
      idSource: this.idSource,
      workspaceRoot: this.workspaceRoot,
      dependencyRoot: this.dependencyRoot,
      dependencyCacheRoot: this.dependencyCacheRoot,
      storageIsolation: this.storageIsolation,
      storageProber: this.storageProber,
      workspaceSlots: this.slots?.entries(),
      cgroupParentSlice: this.cgroupParentSlice,
      identityProvider: this.identityProvider,
      serviceUid: this.serviceUid,
      serviceGid: this.serviceGid,
      probeInfoTimeoutMs: this.probeInfoTimeoutMs,
      ...this.lifecycle.probeHooks(),
      probeInvocation: async (unit): Promise<InvocationProbe> => {
        const outcome = await probeInvocationBoundary(
          { base: this.base.bind(this), run: this.run },
          this.invocationBoundary,
          unit,
        );
        this.lifecycle.invocationGateSupported = outcome.unavailable === undefined;
        return outcome;
      },
    }).probe();
  }

  /**
   * Binds the lease to a workspace directory and returns the path `createLease` must accept.
   * With a configured slot pool the directory sits inside the lease's provisioned slot; `slot`
   * names the pool entry the node admitted the lease to.
   */
  async createWorkspace(leaseId: string, slot?: string): Promise<string> {
    safeLeaseName(leaseId);
    if (this.slots !== undefined)
      return (await bindLeaseSlot(this.slots, leaseId, slot)).binding.workspace;
    const workspace = join(this.workspaceRoot, leaseId);
    await makeWorkspaceDirectory(workspace);
    return workspace;
  }

  async createLease(options: IsolationLeaseOptions): Promise<IsolationUnit> {
    const { leaseId, kind, limits, workspaceRoot } = options;
    const image = options.image ?? this.defaultLeaseImage();
    const args = { ...options, image };
    this.validateUnit(args);
    this.lifecycle.assertCanCreate(leaseId);
    const workspace = await this.confineLeaseWorkspace(workspaceRoot, leaseId);
    const diskBudget = leaseDiskBudget(limits);
    await this.assertSlotQuotaCoversBudget(leaseId, diskBudget);
    const generation = this.lazyLeaseContainer
      ? await this.firstUse.registerUncreated(args, workspace)
      : await this.firstUse.createStarted(args, workspace);
    if (diskBudget !== undefined) this.diskBudgets.set(leaseId, diskBudget);
    const assertCurrentLease = this.workspaceGate.registerLease(leaseId);
    // Execs waiting on the first create are not registered yet, so a kill reaches them here.
    const waiting = new Map<string, AbortController>();
    return leaseHandle({
      spawn: (spawn, assertOpen) => {
        const launch = (options: typeof spawn): ReturnType<IsolationUnit["spawn"]> =>
          this.executions.spawnLease(leaseId, generation, options, assertOpen, diskBudget);
        // An already created unit launches synchronously, so a kill can find the registered exec.
        if (!this.firstUse.needed(leaseId)) return launch(spawn);
        const killed = new AbortController();
        const options = { ...spawn, signal: AbortSignal.any([spawn.signal, killed.signal]) };
        waiting.set(spawn.execId, killed);
        return this.firstUse
          .ensure(leaseId, generation, options.signal, assertOpen)
          .then(() => launch(options))
          .finally(() => waiting.delete(spawn.execId));
      },
      knowsExec: (id) => waiting.has(id) || this.executions.knowsExec(leaseId, generation, id),
      stop: async (id, release) => {
        for (const [waitingId, killed] of waiting)
          if (id === undefined || id === waitingId) killed.abort();
        await this.executions.stopLease(leaseId, generation, kind, id, release);
      },
      release: async () => {
        if (this.lifecycle.isCurrentGeneration(leaseId, generation))
          await this.releaseUnit(leaseId);
      },
      ...(this.signalsKind(kind)
        ? {
            signal: (id: string, sig: ExecSignal): Promise<boolean> =>
              this.executions.signalExecution(leaseId, id, sig, generation),
          }
        : {}),
      ...(this.offersGitImport(kind) ? { gitImporter: this.gitImporter(image) } : {}),
      ...this.dependencies.attach(this.lifecycle, args, workspace, generation, () => {
        this.assertWorkspaceAvailable(leaseId);
      }),
      applier: (assertOpen) => {
        const budgetStorage =
          diskBudget === undefined
            ? undefined
            : composeRemainingStorage(diskBudget, options.workspaceStorageRemaining, () =>
                this.workspaceRemoval.measure(leaseId),
              );
        const applier = linuxWorkspaceApplier(
          {
            leaseId,
            workspace,
            launcher: this.helperLauncher,
            gate: this.workspaceGate,
            assertAvailable: () => {
              assertCurrentLease();
              assertOpen();
              this.assertWorkspaceAvailable(leaseId);
            },
            workloadProvenStopped: () => this.workspaceWorkloadProvenStopped(leaseId),
            retire: () => {
              this.retiredLeases.add(leaseId);
            },
            managedViews: () => [...(this.managedViews.get(leaseId) ?? [])],
            unitCreated: () => !this.lifecycle.isUncreated(leaseId),
            command: (argv) => this.base(argv),
            run: this.run,
            timeoutMs: this.workspaceStagingTimeoutMs,
            inspectionTimeoutMs: this.workspaceInspectionTimeoutMs,
          },
          budgetStorage?.remaining ?? options.workspaceStorageRemaining,
        );
        return budgetStorage === undefined
          ? applier
          : withDiskBudgetRefresh(applier, budgetStorage.refresh);
      },
    });
  }

  /**
   * Accepts only the workspace directory the lease was bound to. A slot layout puts it one
   * directory deeper than the legacy `<workspaceRoot>/<leaseId>` shape.
   */
  private async confineLeaseWorkspace(configured: string, leaseId: string): Promise<string> {
    const workspace = await confinedWorkspace(
      configured,
      this.workspaceRoot,
      leaseId,
      this.slots !== undefined,
    );
    if (this.slots === undefined) return workspace;
    if (!(await this.slots.matches(leaseId, workspace)))
      throw new Error("lease workspace root does not match the lease slot binding");
    return workspace;
  }

  private assertWorkspaceAvailable(leaseId: string): void {
    this.assertNotRetired(leaseId);
    if (!this.kinds.has(leaseId) || this.teardown.busy(leaseId) || this.suspended.has(leaseId))
      throw new SyncUnavailable("workspace lease is stopping or closed");
    for (const invocation of this.invocations.get(leaseId)?.values() ?? []) {
      if (!this.workspaceInvocationBusy(invocation)) continue;
      throw new SyncUnavailable(
        "cannot synchronize workspace while an invocation is running or its stop is unproven",
      );
    }
  }
  private workspaceInvocationBusy(invocation: InvocationState): boolean {
    const { state, wasLaunched, cleaned, collected, placement } = invocation;
    if (state === "pending" || state === "launched") return true;
    if (!wasLaunched || cleaned === true || collected === true) return false;
    if (placement?.verified === true && placement.leaf === undefined) return false;
    // Check again on retry; an interrupted workload can finish without a targeted stop.
    void this.executions.reclaimEmpty(invocation);
    return true;
  }

  /**
   * Whole-unit invocations become compacted, exited and cleaned only after the unit's stop has
   * completed in a reap; a busy teardown queue means that reap's restart is not yet proven. An
   * empty map is the initial start before any exec; the fixed sleep entrypoint is not workload
   * code that can observe or mutate the workspace.
   */
  private workspaceWorkloadProvenStopped(leaseId: string): boolean {
    if (
      this.teardown.busy(leaseId) ||
      this.suspended.has(leaseId) ||
      !needsWholeUnit(this.kinds.get(leaseId))
    )
      return false;
    for (const invocation of this.invocations.get(leaseId)?.values() ?? []) {
      if (
        !needsWholeUnit(invocation.kind) ||
        invocation.state !== "exited" ||
        invocation.cleaned !== true
      )
        return false;
    }
    return true;
  }
  private async cancelWorkspaceBatch(leaseId: string): Promise<void> {
    if (!(await this.workspaceGate.cancel(leaseId))) this.retiredLeases.add(leaseId);
  }
  private defaultLeaseImage(): string {
    const [image] = this.images;
    if (this.images.size !== 1 || image === undefined)
      throw new Error(
        "createLease requires an explicit image unless exactly one image is allowlisted",
      );
    return image;
  }

  async createUnit(args: CreateUnitArgs): Promise<void> {
    this.validateUnit(args);
    this.lifecycle.assertCanCreate(args.leaseId);
    const budget = leaseDiskBudget(args.limits);
    if (this.slots === undefined) await this.createUnslottedUnit(args);
    else await this.createSlottedUnit(args, this.slots, budget);
    if (budget !== undefined) this.diskBudgets.set(args.leaseId, budget);
  }

  private async createUnslottedUnit(args: CreateUnitArgs): Promise<void> {
    const workspace = join(this.workspaceRoot, args.leaseId);
    // An existing workspace is not owned by this create and must be left alone.
    await makeWorkspaceDirectory(workspace);
    try {
      await this.lifecycle.create(args, workspace);
    } catch (error) {
      await this.lifecycle.removeProbeWorkspace(workspace);
      throw error;
    }
  }

  private async createSlottedUnit(
    args: CreateUnitArgs,
    slots: NonNullable<LinuxContainerBackend["slots"]>,
    budget: LeaseDiskBudget | undefined,
  ): Promise<void> {
    // The quota assertion and the container creation share one failure path with the binding:
    // the direct createUnit path has no owned GC row, so a refused unit must release the
    // binding it created and its workspace itself, or the slot is held with nothing able to
    // free it. A binding that already existed is never dropped.
    const { binding, created } = await bindLeaseSlot(slots, args.leaseId, undefined);
    try {
      await this.assertSlotQuotaCoversBudget(args.leaseId, budget);
      await this.lifecycle.create(args, binding.workspace);
    } catch (error) {
      if (!created) throw error;
      const removed = await this.lifecycle.removeProbeWorkspace(binding.workspace);
      // A binding this call created is released with the workspace it created. When the removal
      // failed the tree is still there and the binding stays with it: a direct createUnit lease
      // has no GC row that would ever retry the removal, so the binding now holds the slot —
      // free() and workspaceExists refuse it — until an operator clears it by hand.
      if (removed.removed) await slots.forget(args.leaseId).catch(() => undefined);
      throw error;
    }
  }

  private validateUnit(args: CreateUnitArgs): void {
    safeLeaseName(args.leaseId);
    this.assertNotRetired(args.leaseId);
    if (
      !["check", "build", "terminal", "scratch"].includes(args.kind) ||
      (args.runtimeNetwork !== undefined && args.runtimeNetwork !== "none")
    )
      throw new Error("unsupported sandbox policy");
    if (!isDigestImage(args.image) || !this.images.has(args.image))
      throw new Error("image is not allowlisted");
  }

  async startUnit(leaseId: string): Promise<void> {
    safeLeaseName(leaseId);
    if (this.firstUse.needed(leaseId)) {
      // The first-use create also starts the unit.
      await this.firstUse.ensure(leaseId, undefined, new AbortController().signal);
      return;
    }
    try {
      await this.lifecycle.start(leaseId);
    } catch (error) {
      await this.firstUse.releaseFailedStart(leaseId, error);
      throw error;
    }
  }

  async spawnIn(args: SpawnInArgs): Promise<CommandResult> {
    // No await for an existing container: a launch registers before a release can run.
    if (this.firstUse.needed(args.leaseId))
      await this.firstUse.ensure(args.leaseId, undefined, args.signal);
    return await this.executions.spawnIn(args, this.diskBudgets.get(args.leaseId));
  }

  async spawnInStream(args: ExecutionArgs): Promise<StreamingCommandResult> {
    // No await for an existing container: a launch registers before a release can run.
    if (this.firstUse.needed(args.leaseId))
      await this.firstUse.ensure(args.leaseId, undefined, args.signal);
    return await this.executions.spawnInStream(args);
  }

  /**
   * The project quota provisioning assigned to the lease's bound slot. Undefined when the pool is
   * unconfigured, the lease has no binding, the slot carries no project id, or the limits are
   * unreadable; the probe gate refuses such a pool before any lease binds.
   */
  private async leaseSlotQuota(leaseId: string): Promise<SlotProjectQuota | undefined> {
    if (this.slots === undefined) return undefined;
    const binding = await this.slots.binding(leaseId);
    if (binding === undefined) return undefined;
    const entry = this.slots.entries().find((slot) => slot.name === binding.slot);
    if (entry?.project === undefined) return undefined;
    return await this.storageProber.slotQuota(entry.directory, entry.project);
  }

  /**
   * The slot pool's hard limits are provisioned independently of the lease class. A lease whose
   * disk budget the bound slot's quota does not enforce exactly is refused before the unit is
   * created: a quota below the budget stops the workload's writes early, a quota above it lets
   * the workload past what the class allows, and an unreadable quota enforces nothing at all.
   */
  private async assertSlotQuotaCoversBudget(
    leaseId: string,
    budget: LeaseDiskBudget | undefined,
  ): Promise<void> {
    if (this.slots === undefined || budget === undefined) return;
    if (!slotQuotaMatchesBudget(await this.leaseSlotQuota(leaseId), budget))
      throw new Error("workspace slot quota does not match the lease disk budget");
  }

  /**
   * Best-effort post-execution check: a workspace over the lease budget, or a workload that exited
   * non-zero with the bound slot's quota saturated — measured workspace usage inside the
   * saturation window the quota docs state, because the kernel stopped its write — means a
   * breach. An unusable measurement reports nothing rather than failing the invocation.
   */
  private async workspaceQuotaBreached(
    leaseId: string,
    budget: LeaseDiskBudget | undefined,
    exitedCode: number,
  ): Promise<boolean> {
    if (!this.kinds.has(leaseId)) return false;
    try {
      const quota = await this.leaseSlotQuota(leaseId);
      if (budget === undefined && quota === undefined) return false;
      const usage = await this.workspaceRemoval.measure(leaseId);
      if (budget !== undefined && exceedsDiskBudget(budget, usage)) return true;
      if (exitedCode === 0) return false;
      return slotQuotaSaturated(quota, usage);
    } catch {
      return false;
    }
  }

  async execUnit(args: SpawnInArgs): Promise<CommandResult> {
    return await this.spawnIn(args);
  }

  private assertNotRetired(leaseId: string): void {
    if (this.retiredLeases.has(leaseId))
      throw new Error("slot must be retired: lease cleanup could not be proven");
  }

  async killUnit(leaseId: string): Promise<boolean> {
    safeLeaseName(leaseId);
    try {
      await this.releaseUnit(leaseId);
      return true;
    } catch {
      return false;
    }
  }

  async releaseUnit(leaseId: string): Promise<void> {
    this.diskBudgets.delete(leaseId);
    await this.lifecycle.release(leaseId);
  }

  async reap(leaseId: string): Promise<void> {
    await this.lifecycle.reap(leaseId);
  }

  /** Signals one live invocation's payload group inside its lease; see `execSignals`. */
  async signalInvocation(leaseId: string, execId: string, sig: ExecSignal): Promise<boolean> {
    safeLeaseName(leaseId);
    assertValidExecId(execId);
    if (!this.signalsKind(this.kinds.get(leaseId)))
      throw new Error("exec signals are unavailable for this lease");
    return await this.executions.signalExecution(leaseId, execId, sig);
  }

  private signalsKind(kind: SandboxKind | undefined): boolean {
    return this.execSignals && kind !== undefined && this.lifecycle.usesInvocationGate(kind);
  }

  /** Stops one invocation's process tree inside its lease. */
  async stopInvocation(leaseId: string, execId: string): Promise<InvocationStopResult> {
    return await this.lifecycle.stopInvocation(leaseId, execId);
  }
  async hasUnfinishedWorkspacePublish(leaseId: string): Promise<boolean> {
    return await this.workspaceRemoval.hasUnfinishedPublish(
      leaseId,
      this.workspaceStagingTimeoutMs,
    );
  }
  measureWorkspaceTree(leaseId: string): Promise<WorkspaceTreeUsage | undefined> {
    return this.workspaceRemoval.measure(leaseId);
  }
  async removeWorkspaceTree(leaseId: string): Promise<void> {
    this.diskBudgets.delete(leaseId);
    await this.workspaceRemoval.remove(leaseId, this.workspaceStagingTimeoutMs);
    // The tree is gone. A lease with a tree parked under quarantine and no hold recorded
    // for it — the crash window between the quarantine rename and the hold write — keeps
    // its binding: the slot's project still charges the parked tree. Once the hold is
    // recorded the hold, not the binding, fences the slot, and a workspace the lease
    // re-bound elsewhere is forgotten with its tree.
    await forgetUnlessQuarantined(this.slots, this.workspaceRemoval, leaseId);
  }
  revalidateWorkspace(request: WorkspaceRevalidationRequest): Promise<WorkspaceRevalidation> {
    return this.workspaceRevalidator.revalidate(request);
  }
  async adoptWorkspaceTree(
    donorId: string,
    newLeaseId: string,
    _slot?: string,
    limits?: Resources,
  ): Promise<string> {
    return await adoptWorkspaceTree(
      this.slots,
      this.workspaceRemoval,
      this.storageProber,
      this.workspaceStagingTimeoutMs,
      donorId,
      newLeaseId,
      limits,
    );
  }

  async revalidateAndAdoptWorkspaceTree(
    request: WorkspaceRevalidationRequest,
    newLeaseId: string,
    slot?: string,
    limits?: Resources,
  ): Promise<WorkspaceAdoptionAttempt> {
    const separately = (): Promise<WorkspaceAdoptionAttempt> =>
      revalidateThenAdopt(
        () => this.revalidateWorkspace(request),
        () => this.adoptWorkspaceTree(request.leaseId, newLeaseId, slot, limits),
      );
    // A slot layout adopts by transferring the donor's binding, a node-side write the helper
    // cannot make, so only a plain layout walks and renames in one launch.
    if (this.slots !== undefined) return await separately();
    return await revalidateAndAdoptTree(
      this.workspaceRemoval,
      this.workspaceRoot,
      request,
      newLeaseId,
      this.workspaceInspectionTimeoutMs,
      separately,
    );
  }

  async quarantineWorkspaceTree(leaseId: string): Promise<void> {
    await this.workspaceRemoval.quarantine(leaseId);
    // A proven quarantine parks the tree under the workspace root's reserved quarantine, keyed
    // by the lease id. The tree's inodes keep charging its slot's project until the quarantine
    // purge proves it gone, so the lease's binding atomically becomes a hold on that slot: the
    // held slot is excluded from allocation for every lease, the leasing one included, and the
    // lease is free to bind a different slot for a fresh workspace. removeQuarantinedTree
    // releases the hold once the removal is proven. A failed or unsettled rename throws before
    // this point with the tree and the binding still in the slot. On a filesystem that carries
    // the project on the workspace root itself, the quarantine rename can fail EXDEV: the
    // failure leaves the tree and the binding untouched, and the lease's normal GC path removes
    // the tree from its slot.
    await this.slots?.hold(leaseId);
  }
  measureQuarantinedTree(leaseId: string): Promise<WorkspaceTreeUsage | undefined> {
    return this.workspaceRemoval.measureQuarantined(leaseId);
  }
  async removeQuarantinedTree(leaseId: string): Promise<void> {
    // The removal proves the quarantined tree gone, and the hold ends with it. A crash
    // between the proven removal and the forget leaves the hold in place; the retry and the
    // sweep reclaim it, only with the lease's tree also proven absent.
    await removeQuarantinedTreeAction(
      this.slots,
      this.workspaceRemoval,
      this.workspaceStagingTimeoutMs,
      leaseId,
    );
  }
  async sweepWorkspaceStage(leaseId: string): Promise<void> {
    await this.workspaceRemoval.sweepStage(leaseId, this.workspaceStagingTimeoutMs);
    // A stale-claim or settle pass sweeps a lease whose tree is already resolved; the same
    // sweep reclaims its binding when the tree is proven absent and nothing is parked under
    // quarantine for it, so a binding whose lease never returns cannot hold its slot forever.
    await reclaimStaleSlotBinding(this.slots, this.workspaceRemoval, leaseId);
  }
  async proveWorkspaceReclaim(leaseId: string): Promise<void> {
    await proveWorkspaceReclaim(
      this.slots,
      this.workspaceRemoval,
      this.workspaceStagingTimeoutMs,
      leaseId,
    );
  }
  async cleanup(leaseId: string): Promise<void> {
    await this.releaseUnit(leaseId);
  }
}
