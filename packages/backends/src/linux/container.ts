import type { Resources, SandboxKind } from "@cell/contract";

import { needsWholeUnit } from "@cell/executor";

import type {
  FetchCreateCommandResult,
  FetchLease,
  OrphanFetchRemovalResult,
} from "./fetch-unit.js";
import type { LeaseTeardown } from "./teardown.js";
import type { CreateUnitArgs, InvocationStopResult } from "./types.js";
import type { WorkspaceBatchGate } from "./workspace-applier.js";

import { invocationCleanupScript } from "./cleanup.js";
import { invocationMarker } from "./execution.js";
import { FetchLifecycle } from "./fetch-lifecycle.js";
import { type DependencyBindSources, podmanCreateArgv } from "./paths.js";
import { type CommandRequest, type CommandResult, podmanFailure } from "./process.js";
import { scratchCheckArgv, scratchCheckReason } from "./scratch-check.js";
import {
  createSandboxTmpfsVolumes,
  removeSandboxTmpfsVolumes,
  sweepOrphanSandboxVolumes,
  type VolumeSweepResult,
} from "./tmpfs-volumes.js";
import { assertValidExecId, safeLeaseName, safeToRemove, text } from "./validation.js";

export interface InvocationState {
  state: "pending" | "launched" | "exited" | "cancelled";
}

export type RemovalResult =
  { readonly removed: true } | { readonly removed: false; readonly error: Error };

interface ContainerLifecycleDependencies {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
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
  readonly fetchRemovalWaitMs?: number | undefined;
}

const CLEANUP_TIMEOUT_MS = 2_000;
/**
 * A reap's podman start has its own deadline rather than what podman stop leaves of the cleanup
 * deadline: a stop that took nearly all of it would otherwise leave start about a millisecond, and
 * a start that times out retires the lease. Start mounts the unit's storage and tmpfs volumes and
 * chowns their roots, so it gets more room than stop.
 */
const REAP_START_TIMEOUT_MS = 5_000;
/** The deadline for the one in-unit exec that proves the scratch mounts after a start. */
const SCRATCH_CHECK_TIMEOUT_MS = 10_000;
const SCRATCH_CHECK_OUTPUT_MAX_BYTES = 1_048_576;
/** The pause between attempts while a workspace sync holds the unit paused. */
const SCRATCH_CHECK_RETRY_MS = 50;

export class ContainerLifecycle implements FetchLease {
  private readonly dependencies: ContainerLifecycleDependencies;
  private readonly fetchLifecycle: FetchLifecycle;
  private readonly closing = new Set<string>();
  /** Each lease's resource limits, for the scratch check after every start. */
  private readonly limits = new Map<string, Resources>();
  /**
   * Units whose tmpfs volumes this process created and has not yet proven removed: the orphan
   * volume sweep leaves their volumes alone, since they exist briefly before their container.
   */
  private readonly ownedUnits = new Set<string>();
  /** Each lease's scratch check for its latest start: the reason it failed, or undefined. */
  private readonly scratchProofs = new Map<string, Promise<string | undefined>>();
  /** Counts each lease's scratch checks, so a check a later start replaced stops retrying. */
  private readonly scratchGenerations = new Map<string, number>();

  constructor(dependencies: ContainerLifecycleDependencies) {
    this.dependencies = dependencies;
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

  async create(
    args: CreateUnitArgs,
    workspace: string,
    dependencyViews?: DependencyBindSources,
  ): Promise<void> {
    const container = safeLeaseName(args.leaseId);
    const argv = podmanCreateArgv({
      container,
      image: args.image,
      workspace,
      limits: args.limits,
      dependencies: this.dependencies.dependencyRoot,
      ...(dependencyViews === undefined ? {} : { dependencyViews }),
      cgroupParent: this.dependencies.cgroupParentSlice,
    });
    this.ownedUnits.add(container);
    const volumes = await createSandboxTmpfsVolumes(this.dependencies, container, args.limits);
    if (volumes !== undefined) {
      this.ownedUnits.delete(container);
      if (/in use|being used/i.test(text(volumes.stderr))) {
        throw new Error(
          `isolation unit name conflict: ${text(volumes.stderr).slice(0, 4096).trim()}`,
        );
      }
      throw podmanFailure("Podman create isolation unit tmpfs volumes", volumes);
    }
    const created = await this.dependencies.run(this.dependencies.base(argv));
    if (created.code !== 0) throw await this.createFailure(container, created);
    this.dependencies.kinds.set(args.leaseId, args.kind);
    this.limits.set(args.leaseId, args.limits);
  }

  /**
   * The error for a failed podman create. The unit was not created, so nothing holds its volumes:
   * they are removed here, and a removal that cannot be proven is logged and named in the error;
   * the next create of the same unit replaces them, and the orphan volume sweep reclaims them.
   */
  private async createFailure(container: string, created: CommandResult): Promise<Error> {
    const volumesLeft = await removeSandboxTmpfsVolumes(this.dependencies, container);
    this.ownedUnits.delete(container);
    const unproven =
      volumesLeft === undefined
        ? ""
        : podmanFailure("Podman unit tmpfs volume removal", volumesLeft).message;
    if (unproven !== "") console.error(unproven);
    const suffix = unproven === "" ? "" : `; ${unproven}`;
    if (/already exists|name .* in use/i.test(text(created.stderr)))
      return new Error(
        `isolation unit name conflict: ${text(created.stderr).slice(0, 4096).trim()}${suffix}`,
      );
    const failure = podmanFailure("Podman create isolation unit", created);
    return suffix === "" ? failure : new Error(failure.message + suffix, { cause: failure });
  }

  async start(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    const started = await this.dependencies.run(this.dependencies.base(["start", container]));
    if (started.code !== 0) throw podmanFailure("Podman start isolation unit", started);
    this.scratchProofs.set(leaseId, this.checkScratchMounts(leaseId, container));
  }

  /**
   * Proves, from inside a unit that just started, that /tmp and /home/sandbox are the bounded
   * tmpfs mounts the lease asked for, and resolves to the reason they are not, or undefined.
   * Podman mounts a tmpfs volume afresh only when its mount count is zero; a count left above
   * zero by an interrupted cleanup binds the volume's host directory instead, with its old
   * contents and no size or inode cap, and nothing reports it.
   *
   * The check runs alongside whatever follows the start, so it adds no latency there: every exec
   * in the unit first awaits it through assertScratchProven, and nothing runs in a unit whose
   * check has not passed. A workspace sync may pause the unit meanwhile, and Podman refuses an
   * exec in a paused unit, so that refusal is retried until the check's deadline while this is
   * still the check of the unit's latest start. It never rejects.
   */
  private async checkScratchMounts(
    leaseId: string,
    container: string,
  ): Promise<string | undefined> {
    const limits = this.limits.get(leaseId);
    if (limits === undefined) return "the lease's limits are unknown";
    const generation = (this.scratchGenerations.get(leaseId) ?? 0) + 1;
    this.scratchGenerations.set(leaseId, generation);
    const deadline = Date.now() + SCRATCH_CHECK_TIMEOUT_MS;
    try {
      for (;;) {
        const checked = await this.dependencies.run(
          this.dependencies.base(scratchCheckArgv(container), {
            timeoutMs: Math.max(deadline - Date.now(), 1),
            outputMaxBytes: SCRATCH_CHECK_OUTPUT_MAX_BYTES,
          }),
        );
        if (
          checked.code !== 0 &&
          /state improper|is paused/i.test(text(checked.stderr)) &&
          Date.now() < deadline &&
          this.scratchGenerations.get(leaseId) === generation
        ) {
          await Bun.sleep(SCRATCH_CHECK_RETRY_MS);
          continue;
        }
        return checked.code !== 0 || checked.timedOut || checked.outputLimitReached
          ? podmanFailure("Podman scratch mount check", checked).message
          : scratchCheckReason(text(checked.stdout), limits);
      }
    } catch (error) {
      return error instanceof Error ? error.message : "Podman scratch mount check failed";
    }
  }

  /**
   * Waits for the scratch check of the unit's latest start and retires the lease when it failed,
   * so an exec never runs in a unit whose /tmp or /home/sandbox could not be proven. A start that
   * lands while this waits replaces the check, and the replacement is awaited instead.
   */
  async assertScratchProven(leaseId: string): Promise<void> {
    for (;;) {
      const proof = this.scratchProofs.get(leaseId);
      if (proof === undefined) return;
      const reason = await proof;
      if (this.scratchProofs.get(leaseId) !== proof) continue;
      if (reason === undefined) return;
      this.dependencies.retiredLeases.add(leaseId);
      throw new Error(
        `slot must be retired: sandbox scratch mounts could not be proven: ${reason.slice(0, 4096)}`,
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
    readonly remove: (container: string) => Promise<RemovalResult>;
    readonly removeProbeWorkspace: (path: string) => Promise<RemovalResult>;
    readonly claimUnit: (container: string) => () => void;
    readonly sweepOrphanVolumes: () => Promise<VolumeSweepResult>;
  } {
    return {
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

  async release(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    await this.dependencies.teardown.remove(leaseId, async () => {
      this.closing.add(leaseId);
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      if (this.fetchLifecycle.fetchRegistered(leaseId)) await this.endFetch(leaseId);
      const removed = await this.remove(container);
      if (!removed.removed) {
        this.dependencies.retiredLeases.add(leaseId);
        throw new Error(`slot must be retired: ${removed.error.message}`, { cause: removed.error });
      }
      this.dependencies.kinds.delete(leaseId);
      this.limits.delete(leaseId);
      this.scratchProofs.delete(leaseId);
      this.scratchGenerations.delete(leaseId);
      this.closing.delete(leaseId);
      this.dependencies.workspaceGate.forget(leaseId);
      this.dependencies.invocations.delete(leaseId);
    });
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

  beginFetch(leaseId: string): Promise<string> {
    return this.fetchLifecycle.beginFetch(leaseId);
  }

  removeFetchUnit(leaseId: string): Promise<void> {
    return this.fetchLifecycle.removeFetchUnit(leaseId);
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

  hasDependencyLease(leaseId: string): boolean {
    return this.dependencies.kinds.has(leaseId);
  }

  retireDependencyLease(leaseId: string): void {
    this.dependencies.retiredLeases.add(leaseId);
  }

  assertDependencyLease(leaseId: string): void {
    if (!this.dependencies.kinds.has(leaseId)) throw new Error("isolation lease is closed");
    this.assertNotRetired(leaseId);
    this.fetchLifecycle.assertNoFetch(leaseId);
  }

  async detachDependencies(leaseId: string): Promise<void> {
    this.cancelInvocations(leaseId);
    this.dependencies.suspended.add(leaseId);
    await this.provenCleanup(leaseId, async () => {
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      const removed = await this.remove(safeLeaseName(leaseId));
      if (!removed.removed) throw removed.error;
      this.assertNotRetired(leaseId);
    });
  }

  private cancelInvocations(leaseId: string): void {
    for (const invocation of this.dependencies.invocations.get(leaseId)?.values() ?? []) {
      if (invocation.state === "pending") invocation.state = "cancelled";
    }
  }

  async reap(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    this.cancelInvocations(leaseId);
    await this.dependencies.teardown.stop(leaseId, async () => {
      if (this.dependencies.suspended.has(leaseId)) {
        this.assertNotRetired(leaseId);
        return;
      }
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      // Stopping and starting the unit retains the workspace and clears /tmp and /home for the
      // next exec: podman stop unmounts the unit's tmpfs volumes and start mounts them empty.
      // podman restart would keep them mounted, and their contents with them. Stop and start
      // each have their own deadline, and the scratch check after start has its own as well.
      // Until the restarted unit's check settles, an exec waits on this reap's outcome.
      let settle: (reason: string | undefined) => void = () => undefined;
      this.scratchProofs.set(
        leaseId,
        new Promise((resolve) => {
          settle = resolve;
        }),
      );
      try {
        await this.restartUnit(container);
      } catch (error) {
        settle(error instanceof Error ? error.message : "lease reaping failed");
        throw error;
      }
      void this.checkScratchMounts(leaseId, container).then(settle);
    });
  }

  /** The reap's podman stop and podman start. */
  private async restartUnit(container: string): Promise<void> {
    const stopped = await this.dependencies.run(
      this.dependencies.base(["stop", "--time", "0", container], {
        timeoutMs: CLEANUP_TIMEOUT_MS,
        outputMaxBytes: 4096,
      }),
    );
    if (stopped.code !== 0) throw podmanFailure("Podman stop for lease reaping", stopped);
    const started = await this.dependencies.run(
      this.dependencies.base(["start", container], {
        timeoutMs: REAP_START_TIMEOUT_MS,
        outputMaxBytes: 4096,
      }),
    );
    if (started.code !== 0) throw podmanFailure("Podman start for lease reaping", started);
  }

  async stopInvocation(leaseId: string, execId: string): Promise<InvocationStopResult> {
    const container = safeLeaseName(leaseId);
    assertValidExecId(execId);
    this.assertNotRetired(leaseId);
    if (needsWholeUnit(this.dependencies.kinds.get(leaseId)))
      throw new Error("lease requires whole-unit stop");
    const invocation = this.dependencies.invocations.get(leaseId)?.get(execId);
    if (invocation === undefined) throw new Error("unknown exec id");
    if (invocation.state === "pending") invocation.state = "cancelled";
    await this.provenCleanup(leaseId, () =>
      this.dependencies.teardown.stop(leaseId, async () => {
        if (this.dependencies.suspended.has(leaseId)) {
          this.assertNotRetired(leaseId);
          return;
        }
        await this.dependencies.cancelWorkspaceBatch(leaseId);
        if (invocation.state !== "cancelled")
          await this.scanInvocation(container, execId, invocation);
      }),
    );
    return "proven";
  }

  async provenCleanup(leaseId: string, operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      this.dependencies.retiredLeases.add(leaseId);
      const detail = error instanceof Error ? error.message : "unknown cleanup failure";
      throw new Error(`slot must be retired: command cleanup could not be proven: ${detail}`, {
        cause: error,
      });
    }
  }

  private assertNotRetired(leaseId: string): void {
    if (this.dependencies.retiredLeases.has(leaseId))
      throw new Error("slot must be retired: lease cleanup could not be proven");
  }

  private async scanInvocation(
    container: string,
    execId: string,
    invocation: InvocationState,
  ): Promise<void> {
    const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
    const marker = invocationMarker(execId);
    while (Date.now() < deadline) {
      const stopped = await this.dependencies.run(
        this.dependencies.base(
          [
            "exec",
            "--user=1000:1000",
            container,
            "/bin/sh",
            "-c",
            invocationCleanupScript(),
            "cell-reap",
            marker,
            "/proc",
            invocation.state === "launched" ? "require" : "",
          ],
          { timeoutMs: Math.max(deadline - Date.now(), 1), outputMaxBytes: 4096 },
        ),
      );
      if (stopped.code === 0 && !stopped.timedOut) return;
      if (stopped.code !== 2 || stopped.timedOut)
        throw podmanFailure("Podman invocation cleanup", stopped);
      await Bun.sleep(Math.min(50, Math.max(deadline - Date.now(), 0)));
    }
    throw new Error("invocation marker did not become visible before cleanup deadline");
  }

  async remove(container: string): Promise<RemovalResult> {
    try {
      const removed = await this.dependencies.run(
        this.dependencies.base(["rm", "--force", "--volumes", "--time", "0", container], {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      if (
        !removed.timedOut &&
        (removed.code === 0 ||
          (!removed.outputLimitReached && safeToRemove(removed.code, removed.stderr)))
      ) {
        const volumes = await removeSandboxTmpfsVolumes(this.dependencies, container);
        if (volumes === undefined) {
          this.ownedUnits.delete(container);
          return { removed: true };
        }
        const error = podmanFailure("Podman unit tmpfs volume removal", volumes);
        console.error(error.message);
        return { removed: false, error };
      }
      const error = podmanFailure("Podman unit removal", removed);
      console.error(error.message);
      return { removed: false, error };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Podman unit removal failed");
      console.error(failure.message);
      return { removed: false, error: failure };
    }
  }
}
