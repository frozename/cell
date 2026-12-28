import type {
  DataPlaneError,
  GitInResponse,
  ManifestEntry,
  PrepareRequest,
  PrepareResponse,
  SignalResponse,
  SyncApplyResponse,
  SyncPlanResponse,
} from "@cell/contract";

import type {
  ExecClock,
  ExecOptions,
  ExecSignal,
  GitImportEntry,
  IsolationChild,
  IsolationLeaseOptions,
  IsolationUnit,
  StructuredExecResult,
} from "../exec/types.js";
import type { InputSlots } from "../prepare/input-slots.js";
import type { DependencyInputLimits } from "../prepare/lockfile.js";
import type { TupleLocks } from "../prepare/locks.js";
import type { DependencyCacheStore, PrepareNetwork } from "../prepare/types.js";

import { type IsolationBackend, isUnitRemovalUnproven, needsRetirement } from "../backend.js";
import { type CheckCacheOptions, runCachedCheck } from "../exec/check-cache.js";
import { systemClock } from "../exec/clock.js";
import { execErrors, runStructuredExec } from "../exec/core.js";
import { derivePrepareNamespace } from "../prepare/cache-key.js";
import { runPrepare } from "../prepare/run.js";
import { type InspectionSlot, unboundedInspection } from "../workspace/inspection-slot.js";
import { classifyInspection } from "../workspace/inspection.js";
import { SyncCapacity } from "../workspace/sync-errors.js";
import {
  type ArchiveEntry,
  type ArchiveReader,
  type LeaseState,
  SyncLeaseInvalid,
  SyncPreempted,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  validateDesiredManifest,
  type WorkspaceApplier,
  type WorkspaceContentStore,
  type WorkspacePublisher,
  WorkspaceSync,
} from "../workspace/sync.js";
import { ownedEntriesReader } from "../workspace/tar-reader.js";
import { WorkPacer } from "../workspace/work-pacer.js";
import { gitRefusal, gitWorkspace, permitsGitIn } from "./git-in.js";

type Termination = Exclude<LeaseState["state"], "active">;
type WorkspaceOrigin =
  | { readonly origin: "fresh" }
  | {
      readonly origin: "restored";
      readonly manifest: readonly ManifestEntry[];
      readonly ready: boolean;
    };

export interface LeaseRuntimeOptions extends IsolationLeaseOptions {
  readonly backend: IsolationBackend;
  readonly leaseState: () => LeaseState;
  readonly now: () => number;
  readonly nextId: () => string;
  /** Fresh attests an empty per-lease directory. Restored comes from workspace recovery. */
  readonly workspace: WorkspaceOrigin;
  readonly publish: WorkspacePublisher;
  readonly beforeMutation?: (lease: string) => number;
  readonly allowedEnv: ExecOptions["allowedEnv"];
  readonly isCredentialValue: ExecOptions["isCredentialValue"];
  readonly clock?: ExecClock;
  readonly onRetire?: (reason: string) => void;
  /** Opt-in per-client content store for FindMissing-style sync planning; absent means off. */
  readonly content?: WorkspaceContentStore;
  /**
   * Opt-in result cache for a check lease's execs; absent means off, and any other kind ignores
   * it. Its scope must be the lease's client.
   */
  readonly checkCache?: CheckCacheOptions;
  /**
   * Bounds the inspections that sync plans run at once, each held until its plan is made; absent
   * means that nothing does. The check cache has its own option.
   */
  readonly inspectionSlot?: InspectionSlot;
  readonly dependencyCache?: {
    readonly client: string;
    readonly store: DependencyCacheStore;
    readonly locks: TupleLocks;
    readonly slots: InputSlots;
    readonly prepareNetwork: PrepareNetwork;
    readonly limits?: Partial<DependencyInputLimits>;
  };
}

export type LeaseRuntimeResult<T> =
  { readonly ok: true; readonly reply: T } | { readonly ok: false; readonly error: DataPlaneError };

type SyncApplyFields = { readonly planId: string; readonly bytes: number };
export type LeaseRuntimeSyncApplyInput = SyncApplyFields & {
  readonly entries: readonly ArchiveEntry[];
};
export type LeaseRuntimeGitInInput = { readonly head: string; readonly body: Uint8Array };
export type LeaseRuntimeOwnedSyncApplyInput = SyncApplyFields & {
  readonly archive: ArchiveReader;
};

function failed(error: DataPlaneError): { ok: false; error: DataPlaneError } {
  return { ok: false, error };
}

function syncError(error: unknown): DataPlaneError {
  if (error instanceof SyncReject) {
    return { code: error.code, sshExit: 65, message: "Invalid workspace synchronization" };
  }
  if (error instanceof SyncQuota) {
    return { code: error.code, sshExit: 65, message: "Workspace synchronization exceeds quota" };
  }
  if (error instanceof SyncCapacity) {
    return { ...execErrors.unavailable, message: "Sync body capacity unavailable" };
  }
  if (
    error instanceof SyncPreempted ||
    error instanceof SyncLeaseInvalid ||
    error instanceof SyncUnavailable
  ) {
    return execErrors[error.code];
  }
  return execErrors.unavailable;
}

function permitsSync(kind: IsolationLeaseOptions["kind"]): boolean {
  return kind === "check" || kind === "build" || kind === "eval" || kind === "macos-ui";
}

/** What the check cache keys on beside the request: the unit's platform, views and inspector. */
function cacheInputs({
  dependencies,
  workspaceApplier,
}: IsolationUnit): Pick<IsolationUnit, "dependencies" | "workspaceApplier"> {
  return {
    ...(dependencies === undefined ? {} : { dependencies }),
    ...(workspaceApplier === undefined ? {} : { workspaceApplier }),
  };
}

/** Owns one lease's local resources. The node supplies authoritative state and drives termination. */
export class LeaseRuntime {
  private readonly options: LeaseRuntimeOptions;
  private readonly lifetime = new AbortController();
  private unit: IsolationUnit | undefined;
  /** Removes whatever unit this lease may still have; undefined once there is none to remove. */
  private removeUnit: (() => Promise<void>) | undefined;
  private sync: WorkspaceSync | undefined;
  private inspectedWanted: ReadonlyMap<string, number> | undefined;
  private applier: WorkspaceApplier | undefined;
  private operation: Promise<unknown> | undefined;
  private closing: Promise<void> | undefined;
  private terminated: Termination | undefined;
  private retired = false;
  private cleanupUnproven = false;
  private liveExec: string | undefined;

  constructor(options: LeaseRuntimeOptions) {
    this.options = options;
  }

  isReady(): boolean {
    return this.sync?.isReady() === true && this.inactive() === undefined;
  }

  canPrepare(): boolean {
    return this.unit?.dependencies !== undefined && this.options.dependencyCache !== undefined;
  }

  canGitIn(): boolean {
    return this.unit?.gitImport !== undefined && permitsGitIn(this.options.kind);
  }

  canSignal(): boolean {
    return this.unit?.signal !== undefined;
  }

  /**
   * Takes no exclusivity, so it runs beside the exec it targets. Only the exec running now is a
   * target: an earlier ID resolves false here, before the unit is asked, whatever has replaced it.
   * A delivery the unit could not confirm is reported unavailable and never retried.
   */
  async signal(execId: string, sig: ExecSignal): Promise<LeaseRuntimeResult<SignalResponse>> {
    const refusal = this.inactive();
    if (refusal !== undefined) return failed(refusal);
    const { unit } = this;
    if (unit?.signal === undefined) return failed(execErrors.unavailable);
    if (this.liveExec !== execId) return { ok: true, reply: { signalled: false } };
    try {
      return { ok: true, reply: { signalled: await unit.signal(execId, sig) } };
    } catch {
      return failed(execErrors.unavailable);
    }
  }

  isBusy(): boolean {
    return (
      this.operation !== undefined || (this.closing !== undefined && this.removeUnit !== undefined)
    );
  }

  hasSyncPlan(planId: string): boolean {
    return this.sync?.hasPlan(this.options.leaseId, planId) === true;
  }

  /** The memory applying this plan takes for files the content store supplies; 0 for any other. */
  suppliedMemory(planId: string): number {
    return this.sync?.suppliedMemory(this.options.leaseId, planId) ?? 0;
  }

  isRetired(): boolean {
    return this.retired;
  }

  isCleanupUnproven(): boolean {
    return this.cleanupUnproven;
  }

  private readonly leaseState = (): LeaseState =>
    this.terminated === undefined
      ? this.options.leaseState()
      : { state: this.terminated, expiresAt: 0 };

  private leaseError(): DataPlaneError | undefined {
    const { state, expiresAt } = this.leaseState();
    if (state === "preempted") return execErrors.preempted;
    if (state !== "active" || this.options.now() >= expiresAt) return execErrors.lease_invalid;
    return undefined;
  }

  private readonly checkLease = (): void => {
    if (this.leaseError() !== undefined) throw new SyncLeaseInvalid();
  };

  private inactive(): DataPlaneError | undefined {
    return this.leaseError() ?? (this.retired ? execErrors.unavailable : undefined);
  }

  private conflict(): DataPlaneError | undefined {
    return this.inactive() ?? (this.isBusy() ? execErrors.unavailable : undefined);
  }

  private retire(reason: string): void {
    if (this.retired) return;
    this.retired = true;
    this.options.onRetire?.(reason);
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    // Reserve exclusivity before invoking callbacks or the backend.
    const pending = Promise.resolve()
      .then(task)
      .finally(() => {
        this.operation = undefined;
      });
    this.operation = pending;
    return pending;
  }

  start(): Promise<LeaseRuntimeResult<undefined>> {
    const refusal = this.conflict();
    if (refusal !== undefined) return Promise.resolve(failed(refusal));
    if (this.unit !== undefined) return Promise.resolve({ ok: true, reply: undefined });
    return this.run(async () => await this.acquire());
  }

  private async acquire(): Promise<LeaseRuntimeResult<undefined>> {
    const {
      backend,
      leaseId,
      workspaceRoot,
      kind,
      limits,
      image,
      workspaceStorageRemaining,
      beforeUnitReplacement,
    } = this.options;
    const refusal = this.inactive();
    if (refusal !== undefined) return failed(refusal);
    if (!permitsSync(kind) && !permitsGitIn(kind)) {
      return failed({
        ...execErrors.unavailable,
        message: "Lease runtime requires a workspace kind",
      });
    }
    if (backend.createLease === undefined) {
      return failed({ ...execErrors.unavailable, message: "Backend does not support createLease" });
    }
    let unit: IsolationUnit;
    try {
      unit = await backend.createLease({
        leaseId,
        workspaceRoot,
        kind,
        limits,
        ...(image === undefined ? {} : { image }),
        ...(workspaceStorageRemaining === undefined ? {} : { workspaceStorageRemaining }),
        ...(beforeUnitReplacement === undefined ? {} : { beforeUnitReplacement }),
      });
    } catch (error) {
      this.creationFailed(error);
      return failed(this.leaseError() ?? execErrors.unavailable);
    }
    this.unit = unit;
    this.removeUnit = (): Promise<void> => unit.cleanup();
    const liveError = this.leaseError();
    if (liveError !== undefined) {
      await this.cleanup();
      return failed(liveError);
    }
    const { workspaceApplier } = unit;
    if (workspaceApplier === undefined) {
      await this.cleanup();
      return failed(
        this.leaseError() ?? {
          ...execErrors.unavailable,
          message: "Backend has no workspace applier for this kind",
        },
      );
    }
    this.applier = workspaceApplier;
    this.sync = this.createSync(workspaceApplier);
    return { ok: true, reply: undefined };
  }

  private creationFailed(error: unknown): void {
    if (!needsRetirement(error)) return;
    this.cleanupUnproven = true;
    if (isUnitRemovalUnproven(error)) this.removeUnit = (): Promise<void> => error.removeUnit();
    this.retire("Lease creation cleanup could not be proven");
  }

  private createSync(applier: WorkspaceApplier): WorkspaceSync {
    const { now, nextId, publish, workspace, beforeMutation, workspaceStorageRemaining, content } =
      this.options;
    const remainingStorage =
      workspaceStorageRemaining === undefined
        ? undefined
        : (): number => workspaceStorageRemaining().bytes;
    if (workspace.origin === "restored") {
      return WorkspaceSync.restore(workspace, {
        now,
        nextId,
        applier,
        publish,
        ...(remainingStorage === undefined ? {} : { remainingStorage }),
        ...(beforeMutation === undefined ? {} : { beforeMutation }),
        ...(content === undefined ? {} : { content }),
      });
    }
    return new WorkspaceSync(
      now,
      nextId,
      applier,
      publish,
      [],
      false,
      remainingStorage,
      beforeMutation,
      content,
    );
  }

  exec(
    input: Pick<ExecOptions, "args" | "stdout" | "stderr" | "phases"> & {
      readonly signal?: AbortSignal;
    },
  ): Promise<StructuredExecResult> {
    const { unit, sync } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || unit === undefined || sync?.isReady() !== true) {
      return Promise.resolve({
        ...failed(refusal ?? execErrors.unavailable),
        outputLimited: false,
        retireSlot: false,
      });
    }
    return this.run(async (): Promise<StructuredExecResult> => {
      const { kind, limits, allowedEnv, isCredentialValue, clock } = this.options;
      const checkCache = kind === "check" ? this.options.checkCache : undefined;
      const before = this.leaseError();
      if (before !== undefined)
        return { ...failed(before), outputLimited: false, retireSlot: false };
      this.liveExec = input.args.execId;
      const fenced = this.execUnit(unit, sync);
      const options: ExecOptions = {
        ...input,
        unit: checkCache === undefined ? fenced : { ...fenced, ...cacheInputs(unit) },
        kind,
        limits,
        allowedEnv,
        isCredentialValue,
        signal: this.lifetime.signal,
        ...(clock === undefined ? {} : { clock }),
      };
      const completion = await (
        checkCache === undefined
          ? runStructuredExec(options, input.signal)
          : runCachedCheck(options, checkCache, input.signal)
      ).finally(() => {
        this.liveExec = undefined;
      });
      if (completion.retireSlot) this.retire("Execution stop could not be proven");
      const ended = this.leaseError();
      if (ended === undefined) return completion;
      return {
        ...failed(ended),
        retireSlot: completion.retireSlot,
        outputLimited: completion.outputLimited,
      };
    });
  }

  prepare(
    args: Pick<PrepareRequest["args"], "lockfileDigest" | "bun">,
  ): Promise<LeaseRuntimeResult<PrepareResponse>> {
    const { unit, sync } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || unit === undefined || sync?.isReady() !== true) {
      return Promise.resolve(failed(refusal ?? execErrors.unavailable));
    }
    const { dependencyCache, kind, leaseId } = this.options;
    if (dependencyCache === undefined) {
      return Promise.resolve(
        failed({
          ...execErrors.unavailable,
          message: "Prepare not implemented for this node/class",
        }),
      );
    }
    return this.run(async () => {
      const clock = this.options.clock ?? systemClock;
      const started = clock.now();
      const result = await runPrepare({
        ...dependencyCache,
        preparer: unit.dependencies,
        leaseId,
        namespace: derivePrepareNamespace(dependencyCache.client, kind),
        kind,
        lockfileDigest: args.lockfileDigest,
        bun: args.bun,
        nowS: () => Math.floor(this.options.now() / 1000),
        leaseError: () => this.leaseError(),
        signal: this.lifetime.signal,
        retire: (reason) => {
          this.retire(reason);
        },
      });
      if (!result.ok) return result;
      const secs = Math.max(0, (clock.now() - started) / 1000);
      return { ok: true, reply: { ...result.reply, secs } };
    });
  }

  private execUnit(unit: IsolationUnit, sync: WorkspaceSync): IsolationUnit {
    return {
      spawn: async (options): Promise<IsolationChild> => {
        // Even a failed launch can mutate the tree. Fence off persisted readiness first.
        sync.invalidate(this.options.leaseId);
        return await unit.spawn(options);
      },
      kill: (execId) => unit.kill(execId),
      cleanup: () => unit.cleanup(),
    };
  }

  syncPlan(manifest: ManifestEntry[]): Promise<LeaseRuntimeResult<SyncPlanResponse>> {
    const { sync, applier } = this;
    const refusal = this.conflict();
    if (
      refusal !== undefined ||
      sync === undefined ||
      applier === undefined ||
      !permitsSync(this.options.kind)
    )
      return Promise.resolve(failed(refusal ?? execErrors.unavailable));
    return this.run(async () => {
      try {
        const reply = await this.planWorkspace(sync, applier, manifest);
        const ended = this.leaseError();
        return ended === undefined ? { ok: true, reply } : failed(ended);
      } catch (error) {
        return failed(this.leaseError() ?? syncError(error));
      }
    });
  }

  private async planWorkspace(
    sync: WorkspaceSync,
    applier: WorkspaceApplier,
    manifest: ManifestEntry[],
    supply = true,
  ): Promise<SyncPlanResponse> {
    const { leaseId } = this.options;
    const required = sync.requiresInspection();
    const previous = this.inspectedWanted;
    if (!required && previous === undefined)
      return await sync.plan(leaseId, this.leaseState, manifest, undefined, undefined, supply);
    if (applier.inspect === undefined) throw new SyncUnavailable();
    const inspect = applier.inspect.bind(applier);
    const pacer = new WorkPacer(this.checkLease);
    const desired = await validateDesiredManifest(manifest, pacer);
    const wanted = desired.flatMap(({ type, path, size }) =>
      type === "file" ? [{ path, size }] : [],
    );
    if (
      !required &&
      previous?.size === wanted.length &&
      wanted.every(({ path, size }) => previous.get(path) === size)
    )
      return await sync.plan(leaseId, this.leaseState, desired, undefined, undefined, supply);
    const { signal } = this.lifetime;
    const { inspectionSlot = unboundedInspection } = this.options;
    return await inspectionSlot(signal, async () => {
      this.checkLease();
      const { entries, stale } = await classifyInspection(await inspect(signal, wanted), pacer);
      // Until apply publishes a complete snapshot, the retained digest set depends on these hints.
      this.inspectedWanted = new Map(wanted.map(({ path, size }) => [path, size]));
      return await sync.plan(leaseId, this.leaseState, desired, entries, stale, supply);
    });
  }

  syncApply(input: LeaseRuntimeSyncApplyInput): Promise<LeaseRuntimeResult<SyncApplyResponse>> {
    return this.syncApplyArchive(input, {
      read: () => Promise.resolve({ bytes: input.bytes, entries: input.entries }),
    });
  }

  /** The node's data plane hands over an archive it owns; other readers keep WorkspaceSync's defensive copy. */
  syncApplyOwnedArchive(
    input: LeaseRuntimeOwnedSyncApplyInput,
  ): Promise<LeaseRuntimeResult<SyncApplyResponse>> {
    return this.syncApplyArchive(input, input.archive);
  }

  private syncApplyArchive(
    input: SyncApplyFields,
    archive: ArchiveReader,
  ): Promise<LeaseRuntimeResult<SyncApplyResponse>> {
    const { sync } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || sync === undefined || !permitsSync(this.options.kind)) {
      return Promise.resolve(failed(refusal ?? execErrors.unavailable));
    }
    return this.run(async () => {
      try {
        const { planId, bytes } = input;
        await this.detachDependencyViews();
        const reply = await sync.apply(
          this.options.leaseId,
          this.leaseState,
          this.lifetime.signal,
          planId,
          bytes,
          archive,
        );
        this.inspectedWanted = undefined;
        const ended = this.leaseError();
        return ended === undefined ? { ok: true, reply } : failed(ended);
      } catch (error) {
        if (needsRetirement(error)) this.retire("Dependency view detach could not be proven");
        return failed(this.leaseError() ?? syncError(error));
      }
    });
  }

  private async detachDependencyViews(): Promise<void> {
    const dependencies = this.unit?.dependencies;
    const views = dependencies?.currentViews();
    if (views !== null && views !== undefined && views.members.length > 0) {
      await dependencies?.expose(null);
      this.options.dependencyCache?.store.setView(this.options.leaseId, null);
    }
  }

  /**
   * Imports a `git-in` bundle: the unit's hardened importer checks it and returns the head's
   * tree, which then publishes through the same plan and apply as a client sync, so the
   * workspace's own validation, quota and readiness fencing all apply to it.
   */
  gitIn(input: LeaseRuntimeGitInInput): Promise<LeaseRuntimeResult<GitInResponse>> {
    const { sync, applier, unit } = this;
    const gitImport = unit?.gitImport?.bind(unit);
    const refusal = this.conflict();
    if (
      refusal !== undefined ||
      sync === undefined ||
      applier === undefined ||
      gitImport === undefined ||
      !permitsGitIn(this.options.kind)
    )
      return Promise.resolve(failed(refusal ?? execErrors.unavailable));
    return this.run(async () => {
      const inUse = Promise.withResolvers<undefined>();
      try {
        const { head, body } = input;
        const imported = await gitImport(head, body, this.lifetime.signal, inUse.promise);
        const before = this.leaseError();
        if (before !== undefined) return failed(before);
        if (!imported.ok) return failed(gitRefusal(imported.reason));
        await this.publishImport(sync, applier, imported.entries, body.byteLength);
        const ended = this.leaseError();
        return ended === undefined ? { ok: true, reply: { head: imported.head } } : failed(ended);
      } catch (error) {
        if (needsRetirement(error)) this.retire("Dependency view detach could not be proven");
        return failed(this.leaseError() ?? syncError(error));
      } finally {
        // Not awaited: the lease's cleanup may be what ends an install, and it waits for this.
        inUse.resolve(sync.install.end());
      }
    });
  }

  private async publishImport(
    sync: WorkspaceSync,
    applier: WorkspaceApplier,
    imported: readonly GitImportEntry[],
    bytes: number,
  ): Promise<void> {
    const { manifest, archive } = await gitWorkspace(imported, this.checkLease);
    // Validated here, so that a second plan does not validate it again.
    const desired = await validateDesiredManifest(manifest, new WorkPacer(this.checkLease));
    const publish = async (supply: boolean): Promise<void> => {
      const plan = await this.planWorkspace(sync, applier, desired, supply);
      const entries = plan.need.flatMap((path) => {
        const entry = archive.get(path);
        return entry === undefined ? [] : [entry];
      });
      await this.detachDependencyViews();
      await sync.apply(
        this.options.leaseId,
        this.leaseState,
        this.lifetime.signal,
        plan.planId,
        bytes,
        ownedEntriesReader({ bytes, entries }),
      );
    };
    try {
      await publish(true);
    } catch (error) {
      if (!(error instanceof SyncCapacity)) throw error;
      // Refused before anything was read or changed, and the import has every file itself.
      await publish(false);
    }
    this.inspectedWanted = undefined;
  }

  /**
   * Waits for in-flight createLease and kill before cleanup, bounded by backend timeouts. It also
   * waits for the content store to record what a published snapshot uploaded, so the caller first
   * tells a store it passed as `content` to stop. Callers
   * share a running attempt and a proven one stays final; after an attempt that left the unit
   * unproven, `isCleanupUnproven` is true and the next call tries the removal again. That covers
   * the unit of a failed creation whose backend rejected with UnitRemovalUnproven; any other
   * creation that needs retirement leaves nothing to retry and stays unproven.
   */
  terminate(reason: Termination): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.terminated ??= reason;
    const pending = this.operation;
    this.closing = Promise.resolve().then(async () => {
      // cleanup permanently closes the unit. Let a live exec's required kill settle first; its
      // failure belongs to its own caller and does not decide whether the unit is gone.
      await Promise.allSettled([pending]);
      try {
        await this.cleanup();
      } finally {
        if (this.removeUnit !== undefined) this.closing = undefined;
      }
    });
    this.lifetime.abort(reason === "preempted" ? "preempted" : "lease_invalid");
    return this.closing;
  }

  private async cleanup(): Promise<void> {
    if (this.removeUnit === undefined) return;
    try {
      await this.removeUnit();
      this.unit = undefined;
      this.removeUnit = undefined;
      this.cleanupUnproven = false;
    } catch {
      // Keep the removal: a later attempt has no other way to reach the unit. The retirement
      // stays even if that attempt succeeds.
      this.cleanupUnproven = true;
      this.retire("Lease cleanup could not be proven");
    } finally {
      this.sync = undefined;
    }
  }
}
