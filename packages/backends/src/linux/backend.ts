import type { Resources, SandboxKind } from "@cell/contract";
import type {
  IsolationBackend,
  IsolationChild,
  IsolationLeaseOptions,
  IsolationSpawnOptions,
  IsolationUnit,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
  WorkspaceTreeUsage,
} from "@cell/executor";

import { needsWholeUnit, SyncUnavailable, WorkspaceQuotaBreach } from "@cell/executor";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { HelperLauncher, HelperRuntime } from "./helper-launcher.js";
import type {
  CreateUnitArgs,
  InvocationStopResult,
  LinuxBackendOptions,
  LinuxBackendProbe,
  SpawnInArgs,
  StorageIsolation,
} from "./types.js";

import { resolveBackendSettings, TIMEOUT_MS } from "./backend-options.js";
import { ContainerLifecycle, type InvocationState } from "./container.js";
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
import { markFailed, markLaunched, removeExecEnvFile, writeExecEnvFile } from "./exec-env-file.js";
import { execCommand, type ExecutionArgs } from "./execution.js";
import { leaseHandle } from "./lease.js";
import { listLiveLeaseIds } from "./live-lease-ids.js";
import { LinuxProbe } from "./probe.js";
import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  type StreamCommandRequest,
  type StreamingCommandResult,
  streamPodmanProcess,
} from "./process.js";
import {
  defaultStorageProber,
  type SlotProjectQuota,
  type StorageProber,
} from "./storage-limit.js";
import { LeaseTeardown } from "./teardown.js";
import {
  assertValidExecId,
  confinedWorkspace,
  isDigestImage,
  makeWorkspaceDirectory,
  safeLeaseName,
} from "./validation.js";
import { linuxWorkspaceApplier, WorkspaceBatchGate } from "./workspace-applier.js";
import { workspaceMarkerAction } from "./workspace-helper-process.js";
import { type MoveRunner, runMoveProcess } from "./workspace-move-process.js";
import { WorkspaceRemoval } from "./workspace-removal.js";
import { WorkspaceRevalidator } from "./workspace-revalidate.js";
import {
  adoptWorkspaceTree,
  forgetUnlessQuarantined,
  reclaimStaleSlotBinding,
  removeQuarantinedTreeAction,
} from "./workspace-slot-adoption.js";
import {
  bindLeaseSlot,
  slotTreePosition,
  slotWorkspacePath,
  workspaceTreeParent,
} from "./workspace-slot-bindings.js";
import { WorkspaceSlots } from "./workspace-slots.js";

export interface LinuxBackendInternals {
  readonly helperRuntime?: HelperRuntime;
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
  /** Runs tree move helpers; defaults to a process-group runner unless `run` is injected. */
  readonly runMove?: MoveRunner;
  readonly storageProber?: StorageProber;
}

type LaunchControls = Pick<
  StreamCommandRequest,
  "signal" | "afterExit" | "onHostDrainBound" | "onBackendDeadline" | "outputMaxBytes" | "timeoutMs"
>;

// Leave the executor time to fire its deadline before the backend backstop can fire.
const BACKEND_BACKSTOP_GRACE_MS = 1_000;

/** Rootless Podman backend with one fresh container per lease. */
export class LinuxContainerBackend implements IsolationBackend {
  readonly flavour = "linux-container" as const;
  private readonly root: string;
  private readonly workspaceRoot: string;
  private readonly dependencyRoot: string;
  private readonly images: ReadonlySet<string>;
  private readonly podmanPath: string;
  private readonly childEnvironment: Readonly<Record<string, string>>;
  private readonly serviceUid: number;
  private readonly serviceGid: number;
  private readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  private readonly envAllowlist: ReadonlySet<string>;
  private readonly cgroupParentSlice: string | undefined;
  private readonly idSource: () => string;
  private readonly probeInfoTimeoutMs: number;
  private readonly workspaceStagingTimeoutMs: number;
  private readonly workspaceInspectionTimeoutMs: number;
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
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly storageRoot: string;
  private readonly runRoot: string;
  private readonly execEnvDir: string;
  private readonly dependencyCacheRoot: string;
  private readonly storageIsolation: StorageIsolation;
  private readonly storageProber: StorageProber;
  private readonly slots: WorkspaceSlots | undefined;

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
    this.envAllowlist = settings.envAllowlist;
    this.cgroupParentSlice = settings.cgroupParentSlice;
    this.idSource = settings.idSource;
    this.probeInfoTimeoutMs = settings.probeInfoTimeoutMs;
    this.workspaceStagingTimeoutMs = settings.workspaceStagingTimeoutMs;
    this.workspaceInspectionTimeoutMs = settings.workspaceInspectionTimeoutMs;
    this.helperLauncher = settings.helperLauncher;
    this.storageIsolation = settings.storageIsolation;
    this.storageProber = internals.storageProber ?? defaultStorageProber;
    this.storageRoot = settings.storageRoot;
    this.runRoot = settings.runRoot;
    this.execEnvDir = settings.execEnvDir;
    this.run = internals.run ?? runPodmanProcess;
    this.workspaceRemoval = new WorkspaceRemoval(
      this.workspaceRoot,
      this.helperLauncher,
      (argv) => this.base(argv),
      this.run,
      options.workspaceGcTimeoutMs,
      internals.runMove ?? (internals.run === undefined ? runMoveProcess : undefined),
      (leaseId) => slotTreePosition(this.slots, this.workspaceRoot, leaseId),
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
      (leaseId) => this.hasUnfinishedWorkspacePublish(leaseId),
      this.workspaceInspectionTimeoutMs,
      (leaseId) => slotWorkspacePath(this.slots, this.workspaceRoot, leaseId),
    );
    this.dependencyCacheRoot = configuredCacheRoot(this.root, options);
    this.dependencies = new LinuxDependencies(this.root, options, this.storageRoot, {
      base: this.base.bind(this),
      run: this.run,
      launcher: this.helperLauncher,
    });
    this.lifecycle = new ContainerLifecycle({
      base: (argv: readonly string[], extras?: Partial<CommandRequest>): CommandRequest =>
        this.base(argv, extras),
      run: this.run,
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
    });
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
    listLiveLeaseIds(this.run, this.base.bind(this));

  readonly reclaimOrphanedUnits = (): Promise<void> =>
    this.dependencies.reclaimOrphanedUnits((name) => this.lifecycle.removeOrphanFetchUnit(name));

  async probe(): Promise<LinuxBackendProbe> {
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
    const workspace = await this.confineLeaseWorkspace(workspaceRoot, leaseId);
    const diskBudget = leaseDiskBudget(limits);
    await this.assertSlotQuotaCoversBudget(leaseId, diskBudget);
    await this.lifecycle.create(args, workspace);
    try {
      await this.lifecycle.start(leaseId);
    } catch (error) {
      await this.releaseFailedStart(leaseId, error);
      throw error;
    }
    if (diskBudget !== undefined) this.diskBudgets.set(leaseId, diskBudget);
    const assertCurrentLease = this.workspaceGate.registerLease(leaseId);
    return leaseHandle({
      spawn: async (spawn, assertOpen) =>
        await this.spawnLease(leaseId, spawn, assertOpen, diskBudget),
      knowsExec: (id) => this.invocations.get(leaseId)?.has(id) === true,
      stop: (id, release) => this.stopExecution(leaseId, kind, id, release),
      release: () => this.releaseUnit(leaseId),
      ...this.dependencies.attach(this.lifecycle, args, workspace, () => {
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
            retire: () => {
              this.retiredLeases.add(leaseId);
            },
            managedViews: () => [...(this.managedViews.get(leaseId) ?? [])],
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
    for (const { state } of this.invocations.get(leaseId)?.values() ?? []) {
      if (state === "pending" || state === "launched")
        throw new SyncUnavailable("cannot synchronize workspace while an invocation is running");
    }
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

  private async releaseFailedStart(leaseId: string, startup: unknown): Promise<void> {
    try {
      await this.releaseUnit(leaseId);
    } catch (cleanup) {
      throw new AggregateError([startup, cleanup], "slot must be retired: failed lease release", {
        cause: cleanup,
      });
    }
  }

  async createUnit(args: CreateUnitArgs): Promise<void> {
    this.validateUnit(args);
    const budget = leaseDiskBudget(args.limits);
    if (budget !== undefined) this.diskBudgets.set(args.leaseId, budget);
    if (this.slots === undefined) {
      const workspace = join(this.workspaceRoot, args.leaseId);
      // Cleanup may remove only what this call created: a mkdir that failed on an existing
      // directory leaves a live tree the call does not own, and removing it would destroy
      // another unit's workspace.
      let created = false;
      try {
        await makeWorkspaceDirectory(workspace);
        created = true;
        await this.lifecycle.create(args, workspace);
      } catch (error) {
        if (created) await this.lifecycle.removeProbeWorkspace(workspace);
        throw error;
      }
      return;
    }
    // The quota assertion and the container creation share one failure path with the binding:
    // the direct createUnit path has no owned GC row, so a refused unit must release the
    // binding it created and its workspace itself, or the slot is held with nothing able to
    // free it. A binding that already existed is never dropped.
    const { binding, created } = await bindLeaseSlot(this.slots, args.leaseId, undefined);
    try {
      await this.assertSlotQuotaCoversBudget(args.leaseId, budget);
      await this.lifecycle.create(args, binding.workspace);
    } catch (error) {
      const removed = await this.lifecycle.removeProbeWorkspace(binding.workspace);
      // A binding this call created is released with the workspace it created. When the removal
      // failed the tree is still there and the binding stays with it: a direct createUnit lease
      // has no GC row that would ever retry the removal, so the binding now holds the slot —
      // free() and workspaceExists refuse it — until an operator clears it by hand.
      if (created && removed.removed) await this.slots.forget(args.leaseId).catch(() => undefined);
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
    try {
      await this.lifecycle.start(leaseId);
    } catch (error) {
      await this.releaseFailedStart(leaseId, error);
      throw error;
    }
  }

  async spawnIn(args: SpawnInArgs): Promise<CommandResult> {
    const execution = await this.prepareExecution(args, this.directProcessControls(args));
    try {
      markLaunched(execution.invocation);
      const result = await this.run(execution.request);
      if (
        await this.workspaceQuotaBreached(
          args.leaseId,
          this.diskBudgets.get(args.leaseId),
          result.code,
        )
      )
        throw new WorkspaceQuotaBreach();
      return result;
    } catch (error) {
      if (execution.invocation.state === "cancelled") throw error;
      markFailed(execution.invocation);
      return await this.handleExecFailure(error, args, execution.kind);
    } finally {
      await removeExecEnvFile(this.root, execution.envFile);
    }
  }

  async spawnInStream(args: ExecutionArgs): Promise<StreamingCommandResult> {
    const execution = await this.prepareExecution(args, this.directProcessControls(args));
    try {
      markLaunched(execution.invocation);
      const result = streamPodmanProcess(execution.request);
      return {
        ...result,
        exited: result.exited.catch(async (error: unknown): Promise<never> => {
          return await this.handleExecFailure(error, args, execution.kind);
        }),
      };
    } catch (error) {
      await removeExecEnvFile(this.root, execution.envFile);
      if (execution.invocation.state === "cancelled") throw error;
      markFailed(execution.invocation);
      return await this.handleExecFailure(error, args, execution.kind);
    }
  }

  private async spawnLease(
    leaseId: string,
    options: IsolationSpawnOptions,
    assertOpen: () => void,
    diskBudget?: LeaseDiskBudget,
  ): Promise<IsolationChild> {
    assertOpen();
    const args = { ...options, leaseId };
    const { request, invocation, envFile } = await this.prepareExecution(args, {
      // The executor applies one cap across the two lease streams.
      outputMaxBytes: Number.POSITIVE_INFINITY,
      timeoutMs: args.limits.timeoutS * 1000 + BACKEND_BACKSTOP_GRACE_MS,
      onBackendDeadline: async () => {
        console.error("Podman lease backstop fired before executor exit was observed (rc 124)");
        if (!args.signal.aborted && this.invocations.get(leaseId)?.get(args.execId) === invocation)
          await this.stopExecution(leaseId, this.kinds.get(leaseId), args.execId);
      },
    });
    try {
      assertOpen();
      // The executor proves the stop itself. Aborting the Podman client could race the stop scan.
      if (args.signal.aborted) throw new Error("invocation cancelled before launch");
      markLaunched(invocation);
      const { stdout, stderr, exited } = streamPodmanProcess(request);
      return {
        stdout,
        stderr,
        exited: exited.then(async ({ rc, cpuS, peakRssKiB }) => {
          // A workload stopped by the workspace quota reports the quota code, never its own text.
          if (await this.workspaceQuotaBreached(leaseId, diskBudget, rc))
            throw new WorkspaceQuotaBreach();
          return { rc, cpuS, peakRssKiB };
        }),
      };
    } catch (error) {
      markFailed(invocation);
      await removeExecEnvFile(this.root, envFile);
      throw error;
    }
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

  private directProcessControls(args: ExecutionArgs): LaunchControls {
    const kind = this.kinds.get(args.leaseId);
    const stop = async (required: boolean): Promise<void> => {
      if (required || needsWholeUnit(kind))
        await this.stopExecution(args.leaseId, kind, args.execId);
    };
    const stopOnBound = async (): Promise<void> => {
      await stop(true);
    };
    return {
      outputMaxBytes: args.limits.outputMaxBytes,
      timeoutMs: args.limits.timeoutS * 1000,
      signal: args.signal,
      afterExit: async (): Promise<void> => {
        await stop(args.signal.aborted);
      },
      onHostDrainBound: stopOnBound,
      onBackendDeadline: stopOnBound,
    };
  }

  private async prepareExecution<Input extends NonNullable<StreamCommandRequest["stdin"]>>(
    args: ExecutionArgs<Input>,
    controls: LaunchControls,
  ): Promise<{
    readonly request: Omit<StreamCommandRequest, "stdin"> & { readonly stdin?: Input };
    readonly kind: SandboxKind | undefined;
    readonly invocation: InvocationState;
    readonly envFile: string | undefined;
  }> {
    const container = safeLeaseName(args.leaseId);
    this.workspaceGate.assertIdle(args.leaseId);
    assertValidExecId(args.execId);
    this.assertNotRetired(args.leaseId);
    if (this.suspended.has(args.leaseId))
      throw new Error("isolation unit is suspended for dependency prepare");
    const envFilePath = join(this.execEnvDir, randomUUID());
    const command = execCommand(
      args,
      container,
      this.childEnvironment,
      this.envAllowlist,
      envFilePath,
    );
    const entries = this.invocations.get(args.leaseId) ?? new Map<string, InvocationState>();
    if (entries.has(args.execId)) throw new Error("duplicate exec id");
    const invocation: InvocationState = { state: "pending" };
    entries.set(args.execId, invocation);
    this.invocations.set(args.leaseId, entries);
    // Let a stop cancel the invocation before launch; nothing runs before the scratch check passes.
    await this.lifecycle.assertScratchProven(args.leaseId).catch((error: unknown) => {
      if (invocation.state === "pending") entries.delete(args.execId);
      throw error;
    });
    let envFile: string | undefined;
    if (Object.keys(args.env).length > 0) {
      try {
        await writeExecEnvFile(this.root, this.execEnvDir, envFilePath, args.env);
        envFile = envFilePath;
      } catch (error) {
        if (invocation.state === "pending") entries.delete(args.execId);
        throw error;
      }
    }
    return {
      kind: this.kinds.get(args.leaseId),
      invocation,
      envFile,
      request: {
        ...command,
        argv: this.base(command.argv).argv,
        ...controls,
        ...(args.stdin === null ? {} : { stdin: args.stdin }),
        onExit: (): void => {
          invocation.state = "exited";
          void removeExecEnvFile(this.root, envFile);
        },
      },
    };
  }

  private async handleExecFailure(
    error: unknown,
    args: ExecutionArgs,
    kind: SandboxKind | undefined,
  ): Promise<never> {
    if (error instanceof Error && error.message.startsWith("slot must be retired:")) {
      this.retiredLeases.add(args.leaseId);
      throw error;
    }
    if (this.retiredLeases.has(args.leaseId)) throw error;
    if (needsWholeUnit(kind) || args.signal.aborted) {
      await this.stopExecution(args.leaseId, kind, args.execId);
    }
    throw error;
  }
  async execUnit(args: SpawnInArgs): Promise<CommandResult> {
    return await this.spawnIn(args);
  }
  private async stopExecution(
    leaseId: string,
    kind: SandboxKind | undefined,
    execId: string | undefined,
    release = (): Promise<void> => this.releaseUnit(leaseId),
  ): Promise<void> {
    if (needsWholeUnit(kind)) {
      await this.lifecycle.provenCleanup(leaseId, () => this.reap(leaseId));
    } else if (execId !== undefined) {
      await this.stopInvocation(leaseId, execId);
    } else {
      await release();
    }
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
    this.suspended.delete(leaseId);
    this.managedViews.delete(leaseId);
  }

  async reap(leaseId: string): Promise<void> {
    await this.lifecycle.reap(leaseId);
  }

  /** Stops one invocation's process tree inside its lease. */
  async stopInvocation(leaseId: string, execId: string): Promise<InvocationStopResult> {
    return await this.lifecycle.stopInvocation(leaseId, execId);
  }
  async hasUnfinishedWorkspacePublish(leaseId: string): Promise<boolean> {
    const parent = await workspaceTreeParent(this.slots, this.workspaceRoot, leaseId);
    // A lease without a slot tree has no staging area, so nothing can be pending in it.
    if (parent === undefined) return false;
    const command = (argv: readonly string[]): CommandRequest => this.base(argv);
    return await workspaceMarkerAction(
      this.helperLauncher,
      "pending",
      parent,
      leaseId,
      command,
      this.run,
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
  async cleanup(leaseId: string): Promise<void> {
    await this.releaseUnit(leaseId);
  }
}
