import type { Resources, SandboxKind } from "@cell/contract";

import { needsWholeUnit, UnitRemovalUnproven } from "@cell/executor";

import type {
  FetchCreateCommandResult,
  FetchLease,
  OrphanFetchRemovalResult,
} from "./fetch-unit.js";
import type { InvocationBoundary } from "./invocation-boundary.js";
import type { DependencyBindSources } from "./paths.js";
import type { ReapTimer, ReapTimings } from "./reap-timings.js";
import type { RuntimeDialect } from "./runtime-dialect.js";
import type { ScratchOutcome } from "./scratch-check.js";
import type { LeaseTeardown } from "./teardown.js";
import type { CreateUnitArgs, InvocationStopResult } from "./types.js";
import type { UncreatedLeases } from "./uncreated-leases.js";
import type { WorkspaceBatchGate } from "./workspace-applier.js";

import { FetchLifecycle } from "./fetch-lifecycle.js";
import { cancelPending, completedInvocations, type InvocationState } from "./invocation-state.js";
import { podmanDialect } from "./podman-dialect.js";
import { type CommandRequest, type CommandResult, podmanFailure } from "./process.js";
import { timedProof } from "./reap-timings.js";
import { ScratchChecks } from "./scratch-proof.js";
import {
  createSandboxTmpfsVolumes,
  removeSandboxTmpfsVolumes,
  sweepOrphanSandboxVolumes,
  type VolumeSweepResult,
} from "./tmpfs-volumes.js";
import { UnitCreation } from "./unit-creation.js";
import { awaitInvocationClients, startUnit, stopUnit } from "./unit-restart.js";
import { assertValidExecId, safeLeaseName, text } from "./validation.js";

export type RemovalResult =
  { readonly removed: true } | { readonly removed: false; readonly error: Error };

interface ContainerLifecycleDependencies {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
  /** The container engine's argv and failure mapping; Podman's when absent. */
  readonly dialect?: RuntimeDialect | undefined;
  readonly invocationBoundary?: InvocationBoundary;
  readonly dependencyRoot: string;
  readonly cgroupParentSlice: string | undefined;
  readonly kinds: Map<string, SandboxKind>;
  readonly invocations: Map<string, Map<string, InvocationState>>;
  readonly suspended: Set<string>;
  readonly managedViews: Map<string, Set<string>>;
  readonly retiredLeases: Set<string>;
  readonly teardown: LeaseTeardown;
  readonly workspaceGate: WorkspaceBatchGate;
  readonly cancelWorkspaceBatch: (leaseId: string) => Promise<void>;
  /** Only the two writes are needed here; the listing belongs to the live-lease inventory. */
  readonly uncreatedLeases: Pick<UncreatedLeases, "mark" | "clear">;
  readonly fetchRemovalWaitMs?: number | undefined;
  /** Present only when stage timing was opted into; undefined leaves every reap untouched. */
  readonly reapTimings?: ReapTimings | undefined;
}

class UnitNameConflictError extends Error {}

interface UncreatedUnit {
  readonly args: CreateUnitArgs;
  readonly workspace: string;
}

export class ContainerLifecycle implements FetchLease {
  private readonly dependencies: ContainerLifecycleDependencies;
  private readonly dialect: RuntimeDialect;
  private readonly fetchLifecycle: FetchLifecycle;
  invocationGateSupported = false;
  private readonly closing = new Set<string>();
  private readonly generations = new Map<string, symbol>();
  /** Each lease's resource limits, for the scratch check after every start. */
  private readonly limits = new Map<string, Resources>();
  /**
   * Units whose tmpfs volumes this process created and has not yet proven removed: the orphan
   * volume sweep leaves their volumes alone, since they exist briefly before their container.
   */
  private readonly ownedUnits = new Set<string>();
  /**
   * Leases registered without a container. An entry leaves the map the moment a creation is
   * attempted, so release removes whatever that attempt may have left, and returns only once a
   * failed attempt's container is proven removed: a lease still here has nothing in Podman to
   * stop, reap, pause or remove.
   */
  private readonly uncreated = new Map<string, UncreatedUnit>();
  /**
   * The failed creation of each lease whose container may still exist or appear. An entry goes
   * only once a removal has proven the container gone, and until then its lease is retired, or
   * about to be, so that nothing creates over it.
   */
  private readonly ambiguousCreations = new Map<string, UnitCreation>();
  /** Each lease's scratch check for its latest start, as the outcome it settles to. */
  private readonly scratchProofs = new Map<string, Promise<ScratchOutcome>>();
  /** Counts each lease's scratch checks, so a check a later start replaced stops retrying. */
  private readonly scratchGenerations = new Map<string, symbol>();
  /** The checks in flight per unit, which a removal supersedes before `podman rm`. */
  private readonly scratchChecks: ScratchChecks;

  constructor(dependencies: ContainerLifecycleDependencies) {
    this.dependencies = dependencies;
    this.dialect = dependencies.dialect ?? podmanDialect;
    this.scratchChecks = new ScratchChecks(dependencies);
    this.fetchLifecycle = new FetchLifecycle({
      commands: dependencies,
      open: (leaseId): boolean =>
        this.fetchEligible(leaseId) && !dependencies.teardown.busy(leaseId),
      retire: (leaseId): void => {
        this.retireDependencyLease(leaseId);
      },
      removalWaitMs: dependencies.fetchRemovalWaitMs,
    });
  }

  assertCanCreate(leaseId: string): void {
    if (this.closing.has(leaseId) || this.dependencies.teardown.busy(leaseId))
      throw new Error("isolation lease is stopping or closed");
    if (this.generations.has(leaseId)) throw new Error("isolation unit name conflict");
  }

  async create(args: CreateUnitArgs, workspace: string): Promise<symbol> {
    const { leaseId } = args;
    this.assertCanCreate(leaseId);
    const generation = Symbol();
    let unproven: Error | undefined;
    try {
      await this.dependencies.teardown.stop(leaseId, async () => {
        try {
          await this.createContainer(args, workspace);
        } catch (error) {
          if (this.ambiguousCreations.has(leaseId)) unproven = await this.removeOrRetire(leaseId);
          throw error;
        }
        this.generations.set(leaseId, generation);
      });
    } catch (error) {
      // A release that joined this creation may have proven the removal, or failed in its place.
      if (unproven === undefined || !this.ambiguousCreations.has(leaseId)) throw error;
      throw new UnitRemovalUnproven(error, unproven, async () => {
        if (this.ambiguousCreations.has(leaseId)) await this.release(leaseId);
      });
    }
    if (!this.isCurrentGeneration(leaseId, generation))
      throw new Error("isolation lease is stopping or closed");
    return generation;
  }

  /** Registers the lease's generation and limits and defers `podman create` to `materialize`. */
  register(args: CreateUnitArgs, workspace: string): symbol {
    const { leaseId } = args;
    this.assertCanCreate(leaseId);
    safeLeaseName(leaseId);
    const generation = Symbol();
    this.generations.set(leaseId, generation);
    this.dependencies.kinds.set(leaseId, args.kind);
    this.limits.set(leaseId, args.limits);
    this.uncreated.set(leaseId, { args, workspace });
    return generation;
  }

  currentGeneration(leaseId: string): symbol | undefined {
    return this.generations.get(leaseId);
  }

  isUncreated(leaseId: string): boolean {
    return this.uncreated.has(leaseId);
  }

  /**
   * Creates and starts the container of a registered lease that has none. The unit is never
   * created in a suspended lease, whose dependency exposure creates it with the views, nor while
   * a workspace batch holds the lease.
   */
  async materialize(leaseId: string, generation: symbol): Promise<void> {
    if (!this.uncreated.has(leaseId)) return;
    this.assertExecutionOpen(leaseId, generation);
    await this.dependencies.teardown.stop(leaseId, async () => {
      const pending = this.uncreated.get(leaseId);
      if (pending === undefined) return;
      // The queue is busy with this very operation, so assertExecutionOpen cannot be reused.
      this.assertNotRetired(leaseId);
      if (!this.isCurrentGeneration(leaseId, generation) || this.closing.has(leaseId))
        throw new Error("isolation lease is stopping or closed");
      if (this.dependencies.suspended.has(leaseId))
        throw new Error("isolation unit is suspended for dependency prepare");
      this.dependencies.workspaceGate.assertIdle(leaseId);
      // The create may outlive this process; the node treats the call like a unit replacement.
      pending.args.beforeUnitReplacement?.();
      let created = false;
      try {
        await this.createContainer(pending.args, pending.workspace);
        created = true;
        await this.start(leaseId);
      } catch (error) {
        // A command whose exit could not be proven may still create the unit after any removal,
        // so the lease is retired, as an eager create's is, and its release removes the unit.
        if (error instanceof Error && error.message.startsWith("slot must be retired:"))
          this.dependencies.retiredLeases.add(leaseId);
        // A create refused before it ran has already put the lease back.
        else if (!this.uncreated.has(leaseId)) {
          if (created || this.ambiguousCreations.has(leaseId))
            await this.removeFailedFirstUse(leaseId, error);
          await this.uncreate(leaseId, pending);
        }
        throw error;
      }
    });
    if (!this.isCurrentGeneration(leaseId, generation))
      throw new Error("isolation lease is stopping or closed");
  }

  /**
   * Removes the container a failed first use made, or may have made. When it cannot be proven gone
   * the lease is retired, since a retry would create over it.
   */
  private async removeFailedFirstUse(leaseId: string, failure: unknown): Promise<void> {
    this.scratchProofs.delete(leaseId);
    this.scratchGenerations.delete(leaseId);
    const unproven = await this.removeOrRetire(leaseId);
    if (unproven !== undefined)
      throw new AggregateError([failure, unproven], "slot must be retired: failed unit removal", {
        cause: unproven,
      });
  }

  /**
   * Puts a lease whose first use failed, and left no container, back to having none, so the lease
   * stays usable and its next first use creates again.
   */
  private async uncreate(leaseId: string, pending: UncreatedUnit): Promise<void> {
    this.uncreated.set(leaseId, pending);
    await this.dependencies.uncreatedLeases.mark(leaseId).catch((error: unknown) => {
      console.error("uncreated lease mark restore failed", error);
    });
  }

  // Only suspended replacement preserves the generation, under the teardown queue.
  async replaceDependencies(
    args: CreateUnitArgs,
    workspace: string,
    views: DependencyBindSources | undefined,
  ): Promise<void> {
    if (!this.dependencies.suspended.has(args.leaseId))
      throw new Error("isolation unit is not suspended for dependency prepare");
    await this.createContainer(args, workspace, views);
  }

  private async createContainer(
    args: CreateUnitArgs,
    workspace: string,
    dependencyViews?: DependencyBindSources,
  ): Promise<void> {
    // Before the lease's record changes: a create the dialect refuses ran no command, so the
    // lease is left exactly as it was and nothing is removed for it.
    await this.dialect.prepare("unit");
    // A mark outlives the process that wrote it, so every create clears one, lazy or not.
    const marked = await this.dependencies.uncreatedLeases.clear(args.leaseId);
    const pending = this.uncreated.get(args.leaseId);
    this.uncreated.delete(args.leaseId);
    try {
      await this.attemptCreate(args, workspace, dependencyViews);
    } catch (error) {
      // The container that holds the name belongs to someone else, so this attempt created
      // nothing: the lease is left as it was, and release leaves that container alone, as the
      // eager create does.
      if (error instanceof UnitNameConflictError) {
        if (pending !== undefined) this.uncreated.set(args.leaseId, pending);
        if (marked || pending !== undefined)
          await this.dependencies.uncreatedLeases.mark(args.leaseId);
      }
      throw error;
    }
  }

  private async attemptCreate(
    args: CreateUnitArgs,
    workspace: string,
    dependencyViews?: DependencyBindSources,
  ): Promise<void> {
    const container = safeLeaseName(args.leaseId);
    const argv = this.dialect.createArgv({
      container,
      kind: args.kind,
      image: args.image,
      workspace,
      limits: args.limits,
      dependencies: this.dependencies.dependencyRoot,
      ...(dependencyViews === undefined ? {} : { dependencyViews }),
      cgroupParent: this.dependencies.cgroupParentSlice,
    });
    this.ownedUnits.add(container);
    try {
      await this.createVolumes(container, args.limits);
      await this.runCreate(args.leaseId, container, argv);
    } catch (error) {
      // Without a container nothing holds the volumes the attempt may have left, so the orphan
      // sweep may take them.
      if (!this.ambiguousCreations.has(args.leaseId)) this.ownedUnits.delete(container);
      throw error;
    }
    this.dependencies.kinds.set(args.leaseId, args.kind);
    this.limits.set(args.leaseId, args.limits);
  }

  private async createVolumes(container: string, limits: Resources): Promise<void> {
    const volumes = await createSandboxTmpfsVolumes(this.dependencies, container, limits);
    if (volumes !== undefined) {
      if (this.dialect.nameConflict("create-volumes", volumes)) {
        throw new UnitNameConflictError(
          `isolation unit name conflict: ${text(volumes.stderr).slice(0, 4096).trim()}`,
        );
      }
      throw this.dialect.failure("create-volumes", volumes);
    }
  }

  /**
   * Runs the create command. Only a refusal by the engine can mean that another container holds the
   * name; after any other end the client's messages prove nothing. A failure that leaves the
   * container's existence open is recorded and keeps the unit's volumes, which the container may
   * hold: the lease's next removal takes both. The volumes were created for this attempt, and a
   * container that held earlier ones would have refused their replacement, so the name cannot
   * belong to an earlier container.
   */
  private async runCreate(
    leaseId: string,
    container: string,
    argv: readonly string[],
  ): Promise<void> {
    const creation = new UnitCreation();
    let created: CommandResult;
    try {
      created = await creation.run(this.dependencies.run, this.dependencies.base(argv));
    } catch (error) {
      if (creation.ambiguous) this.ambiguousCreations.set(leaseId, creation);
      throw error;
    }
    if (created.code === 0) return;
    if (!creation.ambiguous) throw await this.createFailure(container, created);
    this.ambiguousCreations.set(leaseId, creation);
    throw this.dialect.failure("create", created);
  }

  /**
   * The error for a refused unit create. The unit was not created, so nothing holds its volumes:
   * they are removed here, and a removal that cannot be proven is logged and named in the error;
   * the next create of the same unit replaces them, and the orphan volume sweep reclaims them.
   */
  private async createFailure(container: string, created: CommandResult): Promise<Error> {
    const volumesLeft = await removeSandboxTmpfsVolumes(this.dependencies, container);
    const unproven =
      volumesLeft === undefined ? "" : this.dialect.failure("volume-removal", volumesLeft).message;
    if (unproven !== "") console.error(unproven);
    const suffix = unproven === "" ? "" : `; ${unproven}`;
    if (this.dialect.nameConflict("create", created))
      return new UnitNameConflictError(
        `isolation unit name conflict: ${text(created.stderr).slice(0, 4096).trim()}${suffix}`,
      );
    const failure = this.dialect.failure("create", created);
    return suffix === "" ? failure : new Error(failure.message + suffix, { cause: failure });
  }

  async start(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    const generation = this.generations.get(leaseId);
    this.dependencies.invocationBoundary?.invalidate(container);
    await this.startCleared(container, async () => {
      const started = await this.dependencies.run(
        this.dependencies.base(this.dialect.startArgv(container)),
      );
      if (started.code !== 0) throw this.dialect.failure("start", started);
    });
    if (this.generations.get(leaseId) !== generation)
      throw new Error("isolation lease is stopping or closed");
    this.scratchProofs.set(leaseId, this.checkScratchMounts(leaseId, container));
  }

  /**
   * Proves, from inside a unit that just started, that /tmp and /home/sandbox are the bounded
   * tmpfs mounts the lease asked for, and resolves to the check's outcome.
   * Podman mounts a tmpfs volume afresh only when its mount count is zero; a count left above
   * zero by an interrupted cleanup binds the volume's host directory instead, with its old
   * contents and no size or inode cap, and nothing reports it.
   *
   * The check runs alongside whatever follows the start, so it adds no latency there: every exec
   * in the unit first awaits it through assertScratchProven, and nothing runs in a unit whose
   * check has not passed. A workspace sync may pause the unit meanwhile, and Podman refuses an
   * exec in a paused unit, so that refusal is retried until the check's deadline while this is
   * still the check of the unit's latest start. A removal of the unit supersedes the check
   * first. It never rejects.
   */
  private async checkScratchMounts(leaseId: string, container: string): Promise<ScratchOutcome> {
    const limits = this.limits.get(leaseId);
    if (limits === undefined)
      return { outcome: "failed", reason: "the lease's limits are unknown" };
    const generation = Symbol();
    this.scratchGenerations.set(leaseId, generation);
    return await this.scratchChecks.check(
      container,
      limits,
      () => this.scratchGenerations.get(leaseId) === generation,
    );
  }

  /**
   * Waits for the scratch check of the unit's latest start and retires the lease when it failed,
   * so an exec never runs in a unit whose /tmp or /home/sandbox could not be proven. A start that
   * lands while this waits replaces the check, and the replacement is awaited instead.
   */
  async assertScratchProven(leaseId: string): Promise<void> {
    const generation = this.generations.get(leaseId);
    while (this.generations.get(leaseId) === generation) {
      const proof = this.scratchProofs.get(leaseId);
      if (proof === undefined) return;
      const settled = await proof;
      if (this.scratchProofs.get(leaseId) !== proof) continue;
      // A superseded check reached no verdict: its unit is being removed or restarted, and the
      // caller's own lease checks refuse an exec there.
      if (settled.outcome !== "failed") return;
      this.dependencies.retiredLeases.add(leaseId);
      throw new Error(
        `slot must be retired: sandbox scratch mounts could not be proven: ${settled.reason.slice(0, 4096)}`,
      );
    }
  }

  /**
   * Removes the sandbox tmpfs volumes no container uses, skipping those of units this process is
   * creating or holds and those of a dependency fetch in flight.
   */
  async sweepOrphanVolumes(): Promise<VolumeSweepResult> {
    await this.fetchLifecycle.sweepFetchResidue();
    return await sweepOrphanSandboxVolumes(
      this.dependencies,
      (unit) => this.ownedUnits.has(unit) || this.fetchLifecycle.fetchUnitInFlight(unit),
      (name, unit, remove) => this.fetchLifecycle.removeSweepVolume(name, unit, remove),
    );
  }

  /** The unit operations the backend probe uses, bound to this lifecycle. */
  probeHooks(): {
    readonly dialect: RuntimeDialect;
    readonly remove: (container: string) => Promise<RemovalResult>;
    readonly removeProbeWorkspace: (path: string) => Promise<RemovalResult>;
    readonly claimUnit: (container: string) => () => void;
    readonly sweepOrphanVolumes: () => Promise<VolumeSweepResult>;
  } {
    return {
      dialect: this.dialect,
      remove: (container) => this.remove(container),
      removeProbeWorkspace: (path) => this.removeProbeWorkspace(path),
      claimUnit: (container) => this.claimUnit(container),
      sweepOrphanVolumes: () => this.sweepOrphanVolumes(),
    };
  }

  /**
   * Marks a unit whose volumes the probe is about to create, so the sweep leaves them alone; the
   * returned release drops the mark when the unit was never created. A proven removal drops it too.
   */
  claimUnit(container: string): () => void {
    this.ownedUnits.add(container);
    return () => this.ownedUnits.delete(container);
  }

  /** Removes the workspace of a failed direct creation, unless its unit may still have it bound. */
  async discardWorkspace(leaseId: string, path: string): Promise<RemovalResult> {
    if (this.ambiguousCreations.has(leaseId))
      return { removed: false, error: new Error("unit creation may still use the workspace") };
    return await this.removeProbeWorkspace(path);
  }

  async removeProbeWorkspace(path: string): Promise<RemovalResult> {
    try {
      const removed = await this.dependencies.run(
        this.dependencies.base(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", path], {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      if (removed.code === 0) return { removed: true };
      const error = podmanFailure("Podman probe workspace removal", removed);
      console.error(error.message);
      return { removed: false, error };
    } catch (error) {
      const failure =
        error instanceof Error ? error : new Error("Podman probe workspace removal failed");
      console.error(failure.message);
      return { removed: false, error: failure };
    }
  }

  isCurrentGeneration(leaseId: string, generation: symbol): boolean {
    return this.generations.get(leaseId) === generation;
  }

  usesInvocationGate(kind: SandboxKind): boolean {
    return !needsWholeUnit(kind) && this.invocationGateSupported;
  }

  assertExecutionOpen(
    leaseId: string,
    expectedGeneration?: symbol,
  ): { readonly generation: symbol; readonly kind: SandboxKind } {
    this.assertNotRetired(leaseId);
    const generation = this.generations.get(leaseId);
    const kind = this.dependencies.kinds.get(leaseId);
    if (
      kind === undefined ||
      generation === undefined ||
      (expectedGeneration !== undefined && expectedGeneration !== generation) ||
      this.closing.has(leaseId) ||
      this.dependencies.teardown.busy(leaseId)
    )
      throw new Error("isolation lease is stopping or closed");
    if (this.dependencies.suspended.has(leaseId))
      throw new Error("isolation unit is suspended for dependency prepare");
    return { generation, kind };
  }

  async release(leaseId: string): Promise<void> {
    safeLeaseName(leaseId);
    this.cancelInvocations(leaseId);
    await this.dependencies.teardown.remove(leaseId, async () => {
      this.closing.add(leaseId);
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      const fenced = this.provenCleanup(leaseId, () => this.fenceInvocations(leaseId));
      // The container removal does not depend on settled placement writes, so it is attempted even
      // when the wait for them runs out; the release then reports that wait and stays retryable.
      await Promise.allSettled([fenced]);
      if (this.fetchLifecycle.fetchRegistered(leaseId)) await this.endFetch(leaseId);
      const removed = this.uncreated.has(leaseId)
        ? await this.discardUncreated(leaseId)
        : await this.removeUnit(leaseId);
      if (!removed.removed) {
        this.dependencies.retiredLeases.add(leaseId);
        throw new Error(`slot must be retired: ${removed.error.message}`, { cause: removed.error });
      }
      await fenced;
      await this.provenCleanup(leaseId, () => this.clearInvocationLeaves(leaseId));
      this.dependencies.invocations.delete(leaseId);
      this.dependencies.kinds.delete(leaseId);
      this.generations.delete(leaseId);
      this.uncreated.delete(leaseId);
      this.limits.delete(leaseId);
      this.scratchProofs.delete(leaseId);
      this.scratchGenerations.delete(leaseId);
      this.closing.delete(leaseId);
      this.dependencies.workspaceGate.forget(leaseId);
      this.dependencies.suspended.delete(leaseId);
      this.dependencies.managedViews.delete(leaseId);
    });
  }

  private async discardUncreated(leaseId: string): Promise<{ readonly removed: true }> {
    await this.dependencies.uncreatedLeases.clear(leaseId);
    return { removed: true };
  }

  fetchOpen(leaseId: string): boolean {
    return this.fetchLifecycle.fetchOpen(leaseId);
  }

  readonly fetchRegistered = (leaseId: string): boolean =>
    this.fetchLifecycle.fetchRegistered(leaseId);

  private fetchEligible(leaseId: string): boolean {
    const { kinds, suspended, retiredLeases } = this.dependencies;
    return (
      kinds.has(leaseId) &&
      suspended.has(leaseId) &&
      !this.closing.has(leaseId) &&
      !retiredLeases.has(leaseId)
    );
  }

  beginFetch(leaseId: string, isCurrent?: () => boolean): Promise<string> {
    return this.fetchLifecycle.beginFetch(leaseId, isCurrent);
  }

  removeFetchUnit(leaseId: string, isCurrent?: () => boolean): Promise<void> {
    return this.fetchLifecycle.removeFetchUnit(leaseId, isCurrent);
  }

  createFetchUnit(
    leaseId: string,
    create: (
      trackExit: NonNullable<CommandRequest["trackExit"]>,
      trackRemovalExit: (exit: Promise<number> | undefined) => void,
    ) => Promise<FetchCreateCommandResult>,
  ): Promise<CommandResult> {
    return this.fetchLifecycle.createFetchUnit(leaseId, create);
  }

  endFetch(leaseId: string, reclaimIfUnproven?: () => Promise<void>): Promise<void> {
    return this.fetchLifecycle.endFetch(leaseId, reclaimIfUnproven);
  }

  removeOrphanFetchUnit(name: string): Promise<OrphanFetchRemovalResult> {
    return this.fetchLifecycle.removeOrphanFetchUnit(name);
  }

  get dependencyExposureControls(): {
    lifecycle: ContainerLifecycle;
    teardown: LeaseTeardown;
    suspended: Set<string>;
    managedViews: Map<string, Set<string>>;
  } {
    return {
      lifecycle: this,
      teardown: this.dependencies.teardown,
      suspended: this.dependencies.suspended,
      managedViews: this.dependencies.managedViews,
    };
  }

  retireDependencyLease(leaseId: string): void {
    this.dependencies.retiredLeases.add(leaseId);
  }

  hasDependencyLease(leaseId: string): boolean {
    return this.dependencies.kinds.has(leaseId);
  }

  assertDependencyLease(leaseId: string): void {
    if (!this.hasDependencyLease(leaseId) || this.closing.has(leaseId))
      throw new Error("isolation lease is closed");
    this.assertNotRetired(leaseId);
    this.fetchLifecycle.assertNoFetch(leaseId);
  }

  async detachDependencies(leaseId: string): Promise<void> {
    this.cancelInvocations(leaseId);
    this.scratchProofs.delete(leaseId);
    this.scratchGenerations.delete(leaseId);
    this.dependencies.suspended.add(leaseId);
    await this.provenCleanup(leaseId, async () => {
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      await this.fenceInvocations(leaseId);
      if (!this.uncreated.has(leaseId)) {
        const removed = await this.remove(safeLeaseName(leaseId));
        if (!removed.removed) throw removed.error;
      }
      // The replacement takes the removed unit's name, so no client of that unit may outlive this.
      await awaitInvocationClients(this.dependencies.invocations.get(leaseId)?.values() ?? []);
      await this.clearInvocationLeaves(leaseId);
      this.assertNotRetired(leaseId);
    });
  }
  private cancelInvocations(leaseId: string): void {
    this.dependencies.invocationBoundary?.invalidate(safeLeaseName(leaseId));
    const entries = this.dependencies.invocations.get(leaseId);
    for (const [id, invocation] of entries ?? []) {
      cancelPending(entries, id, invocation);
      invocation.placement?.cancellation.abort();
      invocation.client?.abort();
    }
  }

  private async clearInvocationLeaves(leaseId: string): Promise<void> {
    const { invocations, invocationBoundary } = this.dependencies;
    await invocationBoundary?.clearAfterReap(invocations.get(leaseId)?.values() ?? []);
    invocations.set(leaseId, completedInvocations(invocations.get(leaseId) ?? []));
  }

  private async fenceInvocations(leaseId: string): Promise<void> {
    const { invocations, invocationBoundary } = this.dependencies;
    await invocationBoundary?.fence(invocations.get(leaseId)?.values() ?? []);
  }
  async reap(leaseId: string, stillCurrent: () => boolean = () => true): Promise<void> {
    const container = safeLeaseName(leaseId);
    await this.dependencies.teardown.stop(leaseId, async () => {
      if (!stillCurrent()) return;
      this.cancelInvocations(leaseId);
      if (this.dependencies.suspended.has(leaseId)) {
        this.assertNotRetired(leaseId);
        return;
      }
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      // Only the Podman stop and start are skipped: a lease with no container has none to restart.
      if (this.uncreated.has(leaseId)) {
        this.assertNotRetired(leaseId);
        return;
      }
      const timer = this.dependencies.reapTimings?.begin();
      // Stopping and starting the unit retains the workspace and clears /tmp and /home for the
      // next exec: podman stop unmounts the unit's tmpfs volumes and start mounts them empty.
      // podman restart would keep them mounted, and their contents with them. Stop and start
      // each have their own deadline, and the scratch check after start has its own as well.
      // Until the restarted unit's check settles, an exec waits on this reap's outcome.
      let settle: (outcome: ScratchOutcome) => void = () => undefined;
      this.scratchProofs.set(
        leaseId,
        new Promise((resolve) => {
          settle = resolve;
        }),
      );
      try {
        await this.restartUnit(container, leaseId, timer);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "lease reaping failed";
        settle({ outcome: "failed", reason });
        throw error;
      }
      timer?.mark();
      void timedProof(this.checkScratchMounts(leaseId, container), timer).then(settle);
    });
  }

  private async restartUnit(container: string, leaseId: string, timer?: ReapTimer): Promise<void> {
    await this.fenceInvocations(leaseId);
    const commands = { ...this.dependencies, dialect: this.dialect };
    await stopUnit(commands, container, timer);
    // A finished exec's client has already exited, so this waits only for an interrupted one.
    await awaitInvocationClients(this.dependencies.invocations.get(leaseId)?.values() ?? []);
    await this.clearInvocationLeaves(leaseId);
    await this.startCleared(container, () => startUnit(commands, container, timer));
  }

  /** Starts a unit; a boundary that delegates units retries a start their leftover refused. */
  private async startCleared(container: string, start: () => Promise<void>): Promise<void> {
    const boundary = this.dependencies.invocationBoundary;
    await (boundary === undefined ? start() : boundary.startCleared(container, start));
  }

  private async recoverInvocations(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    this.cancelInvocations(leaseId);
    this.scratchGenerations.delete(leaseId);
    await this.restartUnit(container, leaseId);
    this.scratchProofs.set(leaseId, this.checkScratchMounts(leaseId, container));
    await this.assertScratchProven(leaseId);
    this.assertNotRetired(leaseId);
  }

  async stopInvocation(leaseId: string, execId: string): Promise<InvocationStopResult> {
    safeLeaseName(leaseId);
    assertValidExecId(execId);
    this.assertNotRetired(leaseId);
    if (needsWholeUnit(this.dependencies.kinds.get(leaseId)))
      throw new Error("lease requires whole-unit stop");
    const entries = this.dependencies.invocations.get(leaseId);
    const invocation = entries?.get(execId);
    if (invocation === undefined) throw new Error("unknown exec id");
    cancelPending(entries, execId, invocation);
    invocation.placement?.cancellation.abort();
    await this.dependencies.teardown.stop(leaseId, async () => {
      if (this.dependencies.invocations.get(leaseId) !== entries) return;
      this.assertNotRetired(leaseId);
      if (this.dependencies.suspended.has(leaseId)) return;
      await this.provenCleanup(leaseId, async () => {
        await this.dependencies.cancelWorkspaceBatch(leaseId);
        if (
          entries?.get(execId) !== invocation ||
          !invocation.wasLaunched ||
          invocation.cleaned === true
        )
          return;
        if (await this.tryTargetedStop(invocation)) invocation.cleaned = true;
        else await this.recoverInvocations(leaseId);
      });
    });
    return "proven";
  }
  private async tryTargetedStop(invocation: InvocationState): Promise<boolean> {
    const { invocationBoundary } = this.dependencies;
    if (invocationBoundary === undefined || invocation.placement === undefined) return false;
    try {
      await invocationBoundary.stop(invocation.placement);
      return true;
    } catch {
      return false;
    }
  }

  async provenCleanup(leaseId: string, operation: () => Promise<void>): Promise<void> {
    const generation = this.generations.get(leaseId);
    try {
      await operation();
    } catch (error) {
      if (this.generations.get(leaseId) === generation)
        this.dependencies.retiredLeases.add(leaseId);
      const detail = error instanceof Error ? error.message : "unknown cleanup failure";
      throw new Error(`slot must be retired: command cleanup could not be proven: ${detail}`, {
        cause: error,
      });
    }
  }

  isRetired(leaseId: string): boolean {
    return this.dependencies.retiredLeases.has(leaseId);
  }

  retireExecutionLease(leaseId: string): void {
    this.dependencies.retiredLeases.add(leaseId);
  }

  private assertNotRetired(leaseId: string): void {
    if (this.isRetired(leaseId))
      throw new Error("slot must be retired: lease cleanup could not be proven");
  }

  /**
   * Removes a lease's container and volumes. After an ambiguous creation the removal counts as
   * proven only when it started once that creation was over; before that it still removes what
   * exists, and reports that the container may yet appear.
   */
  private async removeUnit(leaseId: string): Promise<RemovalResult> {
    const over = (await this.ambiguousCreations.get(leaseId)?.over()) ?? true;
    const removed = await this.remove(safeLeaseName(leaseId));
    if (!removed.removed) return removed;
    if (!over) return { removed: false, error: new Error("unit creation may still finish") };
    this.ambiguousCreations.delete(leaseId);
    return removed;
  }

  /** Removes a failed creation's unit; retires the lease and returns why when that is unproven. */
  private async removeOrRetire(leaseId: string): Promise<Error | undefined> {
    const removed = await this.removeUnit(leaseId);
    if (removed.removed) return undefined;
    this.dependencies.retiredLeases.add(leaseId);
    return removed.error;
  }

  /** A failed removal that says the unit was already gone counts only once Podman confirms it. */
  private async provenMissing(container: string, removed: CommandResult): Promise<boolean> {
    if (!this.dialect.missing(removed)) return false;
    try {
      const checked = await this.dependencies.run(
        this.dependencies.base(this.dialect.existsArgv(container), {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      return this.dialect.absent(checked);
    } catch {
      return false;
    }
  }

  async remove(container: string): Promise<RemovalResult> {
    try {
      // A scratch check exec racing the removal would outlive the unit, waiting on it for seconds.
      await this.scratchChecks.supersede(container);
      const removed = await this.dependencies.run(
        this.dependencies.base(this.dialect.removeArgv(container), {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      if (this.dialect.removed(removed) || (await this.provenMissing(container, removed))) {
        const volumes = await removeSandboxTmpfsVolumes(this.dependencies, container);
        if (volumes === undefined) {
          this.ownedUnits.delete(container);
          return { removed: true };
        }
        const error = this.dialect.failure("volume-removal", volumes);
        console.error(error.message);
        return { removed: false, error };
      }
      const error = this.dialect.failure("remove", removed);
      console.error(error.message);
      return { removed: false, error };
    } catch (error) {
      const failure = error instanceof Error ? error : this.dialect.failure("remove");
      console.error(failure.message);
      return { removed: false, error: failure };
    } finally {
      this.scratchChecks.removalSettled(container);
    }
  }
}
