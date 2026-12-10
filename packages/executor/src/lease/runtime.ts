import type {
  DataPlaneError,
  ManifestEntry,
  SyncApplyResponse,
  SyncPlanResponse,
} from "@cell/contract";

import type { IsolationBackend } from "../backend.js";
import type {
  ExecClock,
  ExecOptions,
  IsolationLeaseOptions,
  IsolationUnit,
  StructuredExecResult,
} from "../exec/types.js";

import { execErrors, runStructuredExec } from "../exec/core.js";
import {
  type ArchiveEntry,
  type LeaseState,
  SyncLeaseInvalid,
  SyncPreempted,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  type WorkspaceApplier,
  type WorkspacePublisher,
  WorkspaceSync,
} from "../workspace/sync.js";

type Termination = Exclude<LeaseState["state"], "active">;

export interface LeaseRuntimeOptions extends IsolationLeaseOptions {
  readonly backend: IsolationBackend;
  readonly leaseState: () => LeaseState;
  readonly now: () => number;
  readonly nextId: () => string;
  readonly publish: WorkspacePublisher;
  readonly allowedEnv: ExecOptions["allowedEnv"];
  readonly isCredentialValue: ExecOptions["isCredentialValue"];
  readonly clock?: ExecClock;
  readonly onRetire?: (reason: string) => void;
}

export type LeaseRuntimeResult<T> =
  { readonly ok: true; readonly reply: T } | { readonly ok: false; readonly error: DataPlaneError };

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

function needsRetirement(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("slot must be retired:");
}

/** Owns one lease's local resources. The node supplies authoritative state and drives termination. */
export class LeaseRuntime {
  private readonly options: LeaseRuntimeOptions;
  private readonly lifetime = new AbortController();
  private unit: IsolationUnit | undefined;
  private sync: WorkspaceSync | undefined;
  private operation: Promise<unknown> | undefined;
  private closing: Promise<void> | undefined;
  private terminated: Termination | undefined;
  private retired = false;

  constructor(options: LeaseRuntimeOptions) {
    this.options = options;
  }

  isReady(): boolean {
    return this.sync?.isReady() === true && this.inactive() === undefined;
  }

  isBusy(): boolean {
    return this.operation !== undefined || (this.closing !== undefined && this.unit !== undefined);
  }

  isRetired(): boolean {
    return this.retired;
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

  private inactive(): DataPlaneError | undefined {
    return this.retired ? execErrors.unavailable : this.leaseError();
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
    const { backend, leaseId, workspaceRoot, kind, limits, image, workspaceStorageRemaining } =
      this.options;
    const refusal = this.inactive();
    if (refusal !== undefined) return failed(refusal);
    if (backend.createLease === undefined) {
      return failed({ ...execErrors.unavailable, message: "Backend does not support createLease" });
    }
    try {
      this.unit = await backend.createLease({
        leaseId,
        workspaceRoot,
        kind,
        limits,
        ...(image === undefined ? {} : { image }),
        ...(workspaceStorageRemaining === undefined ? {} : { workspaceStorageRemaining }),
      });
    } catch (error) {
      if (needsRetirement(error)) this.retire("Lease creation cleanup could not be proven");
      return failed(this.leaseError() ?? execErrors.unavailable);
    }
    const liveError = this.leaseError();
    if (liveError !== undefined) {
      await this.cleanup();
      return failed(liveError);
    }
    if (permitsSync(kind)) {
      const { workspaceApplier } = this.unit;
      if (workspaceApplier === undefined) {
        await this.cleanup();
        return failed(
          this.leaseError() ?? {
            ...execErrors.unavailable,
            message: "Backend has no workspace applier for this kind",
          },
        );
      }
      this.sync = this.createSync(workspaceApplier);
    }
    return { ok: true, reply: undefined };
  }

  private createSync(applier: WorkspaceApplier): WorkspaceSync {
    const { now, nextId, publish, workspaceStorageRemaining } = this.options;
    const sync = new WorkspaceSync(
      now,
      nextId,
      applier,
      publish,
      [],
      false,
      workspaceStorageRemaining === undefined
        ? undefined
        : (): number => workspaceStorageRemaining().bytes,
    );
    // The caller must attest to the actual tree, even when it is empty.
    sync.invalidate();
    return sync;
  }

  exec(input: Pick<ExecOptions, "args" | "stdout" | "stderr">): Promise<StructuredExecResult> {
    const { unit } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || unit === undefined || this.sync?.isReady() !== true) {
      return Promise.resolve({
        ...failed(refusal ?? execErrors.unavailable),
        outputLimited: false,
        retireSlot: false,
      });
    }
    return this.run(async (): Promise<StructuredExecResult> => {
      const { kind, limits, allowedEnv, isCredentialValue, clock } = this.options;
      const before = this.leaseError();
      if (before !== undefined)
        return { ...failed(before), outputLimited: false, retireSlot: false };
      const completion = await runStructuredExec({
        ...input,
        unit,
        kind,
        limits,
        allowedEnv,
        isCredentialValue,
        signal: this.lifetime.signal,
        ...(clock === undefined ? {} : { clock }),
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

  /** Provide the inspected tree for the first plan and after an invalidated snapshot. */
  syncPlan(
    manifest: ManifestEntry[],
    inspected?: ManifestEntry[],
  ): LeaseRuntimeResult<SyncPlanResponse> {
    const { sync } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || sync === undefined)
      return failed(refusal ?? execErrors.unavailable);
    try {
      return {
        ok: true,
        reply: sync.plan(this.options.leaseId, this.leaseState, manifest, inspected),
      };
    } catch (error) {
      return failed(this.leaseError() ?? syncError(error));
    }
  }

  syncApply(input: {
    readonly planId: string;
    readonly bytes: number;
    readonly entries: readonly ArchiveEntry[];
  }): Promise<LeaseRuntimeResult<SyncApplyResponse>> {
    const { sync } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || sync === undefined) {
      return Promise.resolve(failed(refusal ?? execErrors.unavailable));
    }
    return this.run(async () => {
      try {
        const { planId, bytes, entries } = input;
        const reply = await sync.apply(
          this.options.leaseId,
          this.leaseState,
          this.lifetime.signal,
          planId,
          bytes,
          {
            read: () => Promise.resolve({ bytes, entries }),
          },
        );
        const ended = this.leaseError();
        return ended === undefined ? { ok: true, reply } : failed(ended);
      } catch (error) {
        return failed(this.leaseError() ?? syncError(error));
      }
    });
  }

  terminate(reason: Termination): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.terminated = reason;
    const pending = this.operation;
    this.closing = Promise.resolve().then(async () => {
      try {
        // cleanup permanently closes the unit. Let a live exec's required kill settle first.
        await pending;
      } finally {
        await this.cleanup();
      }
    });
    this.lifetime.abort(reason === "preempted" ? "preempted" : "lease_invalid");
    return this.closing;
  }

  private async cleanup(): Promise<void> {
    if (this.unit === undefined) return;
    try {
      await this.unit.cleanup();
    } catch {
      this.retire("Lease cleanup could not be proven");
    } finally {
      this.unit = undefined;
      this.sync = undefined;
    }
  }
}
