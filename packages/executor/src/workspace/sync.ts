import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import type {
  ArchiveEntry,
  ArchiveReader,
  LeaseState,
  PrepareWorkspacePublication,
  WorkspaceApplier,
  WorkspacePublisher,
} from "./sync-types.js";

import {
  manifestBlobs,
  NOTHING_SUPPLIED,
  planWithContent,
  recordPublished,
  suppliedBytes,
  type SuppliedFiles,
  suppliedFiles,
  type WorkspaceContentStore,
} from "./content.js";
import { withChangedParents } from "./parent-times.js";
import { calculatePlan } from "./plan.js";
import { RunningInstall } from "./running-install.js";
import { SyncLeaseInvalid, SyncPreempted, SyncQuota, SyncUnavailable } from "./sync-errors.js";
import {
  canonicalArchive,
  payloadBytes,
  type Plan,
  reject,
  validateArchive,
  validateDesiredManifest,
  validateInspected,
  validateSupplied,
} from "./sync-input.js";
import { transferOwnedArchive } from "./tar-reader.js";
import { maxArchiveWireBytes } from "./transfer-limits.js";
import { planResponses } from "./validated.js";
import { WorkPacer } from "./work-pacer.js";

export type { ContentBlob, ContentHold, ContentPin, WorkspaceContentStore } from "./content.js";
export {
  SyncLeaseInvalid,
  SyncPreempted,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
} from "./sync-errors.js";
export { validateDesiredManifest } from "./sync-input.js";
export type {
  ArchiveEntry,
  ArchiveReader,
  LeaseState,
  PrepareWorkspacePublication,
  WorkspaceApplier,
  WorkspacePublisher,
} from "./sync-types.js";

function byteOrder(left: ArchiveEntry, right: ArchiveEntry): number {
  return Buffer.compare(Buffer.from(left.path), Buffer.from(right.path));
}

/** What a plan is calculated from; it is issued only if none of it has changed since. */
interface PlanBase {
  readonly generation: number;
  readonly snapshot: ManifestEntry[] | undefined;
  readonly stale: readonly string[];
  readonly needsInspection: boolean;
}

/**
 * Synchronizes plain data decoded by the node wire decoder. Wire bytes are untrusted;
 * in-process objects and intrinsics are trusted. Record accessors and exotic prototypes
 * are rejected. Byte arrays contribute only their indexed data.
 * The clock returns milliseconds since the Unix epoch. The lease signal must abort on
 * release, expiry or preemption and remains aborted thereafter. nextId must never
 * return an identifier it has returned before. remainingStorage returns bytes.
 * initial describes the actual workspace snapshot; ready indicates whether it is
 * usable. After invalidation, inspected must describe the actual workspace
 * snapshot before a new plan can be issued. A durable publisher couples staging with
 * its markUnready hook unless an explicit beforeMutation hook is supplied. The hook
 * must durably invalidate readiness, return its fence, or throw. The in-memory
 * readiness flag is a cache, not authority for live admission.
 */
export class WorkspaceSync {
  private current: Plan | undefined;
  private readonly ids = new Map<string, number>();
  private snapshot: ManifestEntry[] | undefined;
  private stale: readonly string[] = [];
  private generation = 0;
  private ready: boolean;
  private busy = false;
  private needsInspection = false;
  readonly install = new RunningInstall();
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly applier: WorkspaceApplier;
  private readonly publish: WorkspacePublisher;
  private readonly remainingStorage: () => number;
  private readonly beforeMutation: ((lease: string) => void) | undefined;
  private mutationFence: number | undefined;
  private readonly content: WorkspaceContentStore | undefined;

  constructor(
    now: () => number,
    nextId: () => string,
    applier: WorkspaceApplier,
    publish: WorkspacePublisher,
    initial: readonly ManifestEntry[] = [],
    ready = false,
    remainingStorage: () => number = () => Number.MAX_SAFE_INTEGER,
    beforeMutation?: (lease: string) => number,
    content?: WorkspaceContentStore,
  ) {
    this.content = content;
    this.remainingStorage = remainingStorage;
    this.now = now;
    this.nextId = nextId;
    this.applier = applier;
    this.publish = publish;
    this.snapshot = structuredClone([...initial]);
    this.ready = ready;
    const markUnready = beforeMutation ?? publish.markUnready;
    if (markUnready !== undefined) {
      this.beforeMutation = (lease): void => {
        this.mutationFence = markUnready(lease);
      };
    }
  }

  /** Restore a recovered snapshot, or require inspection for the empty unready recovery fallback. */
  static restore(
    snapshot: { readonly manifest: readonly ManifestEntry[]; readonly ready: boolean },
    options: {
      now: () => number;
      nextId: () => string;
      applier: WorkspaceApplier;
      publish: WorkspacePublisher;
      remainingStorage?: () => number;
      beforeMutation?: (lease: string) => number;
      /** Opt-in per-client content store; absent leaves every transfer as before. */
      content?: WorkspaceContentStore;
    },
  ): WorkspaceSync {
    const sync = new WorkspaceSync(
      options.now,
      options.nextId,
      options.applier,
      options.publish,
      snapshot.manifest,
      snapshot.ready,
      options.remainingStorage,
      options.beforeMutation,
      options.content,
    );
    // Recovery's fallback does not attest that the retained tree is empty.
    if (!snapshot.ready && snapshot.manifest.length === 0) sync.snapshot = undefined;
    return sync;
  }

  isReady(): boolean {
    return this.ready;
  }

  /** Side-effect-free test of whether apply could still match this plan, for early refusal. */
  hasPlan(lease: string, planId: string): boolean {
    const plan = this.current;
    return (
      plan?.response.planId === planId &&
      plan.lease === lease &&
      plan.generation === this.generation
    );
  }

  requiresInspection(): boolean {
    return this.needsInspection || this.snapshot === undefined;
  }

  /**
   * Plans the changes that make the workspace match `desired`. The event loop is yielded during
   * the work, and an ended lease stops it at the next yield. An apply, an invalidation or another
   * plan's inspection that comes in between makes this plan unavailable, so none is issued for a
   * workspace that has moved on.
   */
  async plan(
    lease: string,
    leaseState: () => LeaseState,
    desired: ManifestEntry[],
    inspected?: ManifestEntry[],
    stale: readonly string[] = [],
  ): Promise<SyncPlanResponse> {
    this.checkLease(leaseState);
    try {
      const pacer = this.pacer(leaseState);
      const start = this.planBase();
      const manifest = await validateDesiredManifest(desired, pacer);
      this.checkLease(leaseState);
      this.checkBase(start);
      const base = await this.inspectedBase(start, inspected, stale, pacer);
      return await this.issue(lease, leaseState, manifest, base, pacer);
    } catch (error) {
      this.checkLease(leaseState);
      throw error;
    }
  }

  private planBase(): PlanBase {
    const { generation, snapshot, stale, needsInspection } = this;
    return { generation, snapshot, stale, needsInspection };
  }

  private checkBase(base: PlanBase): void {
    if (
      this.busy ||
      this.generation !== base.generation ||
      this.snapshot !== base.snapshot ||
      this.needsInspection !== base.needsInspection
    )
      throw new SyncUnavailable();
  }

  /** Takes `inspected` as the snapshot, or requires a snapshot that needs no inspection. */
  private async inspectedBase(
    start: PlanBase,
    inspected: ManifestEntry[] | undefined,
    stale: readonly string[],
    pacer: WorkPacer,
  ): Promise<PlanBase & { readonly snapshot: ManifestEntry[] }> {
    if (inspected === undefined) {
      if (start.needsInspection || start.snapshot === undefined) reject();
      return { ...start, snapshot: start.snapshot };
    }
    const snapshot = await validateInspected(inspected, pacer);
    this.checkBase(start);
    this.snapshot = snapshot;
    this.stale = [...stale];
    this.needsInspection = false;
    return { ...this.planBase(), snapshot };
  }

  /** Calculates the plan, then checks and issues it in one step without a yield. */
  private async issue(
    lease: string,
    leaseState: () => LeaseState,
    manifest: ManifestEntry[],
    base: PlanBase & { readonly snapshot: ManifestEntry[] },
    pacer: WorkPacer,
  ): Promise<SyncPlanResponse> {
    const id = this.nextId();
    this.checkId(id);
    const response = await calculatePlan(base.snapshot, manifest, id, pacer, base.stale);
    this.checkLease(leaseState);
    const content = await planWithContent(response, manifest, this.content, pacer);
    try {
      const expiry = this.checkLease(leaseState);
      this.checkBase(base);
      this.checkId(id);
      this.ids.set(id, expiry);
    } catch (error) {
      await content.pin?.releasePaced();
      throw error;
    }
    const replaced = this.current?.pin;
    this.current = {
      lease,
      generation: this.generation,
      response: content.response,
      manifest,
      supplied: content.supplied,
      pin: content.pin,
    };
    if (replaced !== undefined) {
      await replaced.releasePaced();
      this.checkLease(leaseState);
    }
    // A copy, so that the caller cannot change the plan that apply follows.
    const { planId, need, remove } = content.response;
    return planResponses.mark({ planId, need: [...need], remove: [...remove] });
  }

  private checkId(id: string): void {
    for (const [issued, expiry] of this.ids) {
      if (this.now() >= expiry) this.ids.delete(issued);
    }
    if (this.ids.has(id)) reject();
  }

  invalidate(lease: string): void {
    if (this.busy) throw new SyncUnavailable();
    this.ready = false;
    this.generation += 1;
    this.needsInspection = true;
    this.current?.pin?.release();
    this.beforeMutation?.(lease);
  }

  private checkLease(query: () => LeaseState, signal?: AbortSignal): number {
    const state: unknown = query();
    const now = this.now();
    if (
      typeof state !== "object" ||
      state === null ||
      !("state" in state) ||
      !("expiresAt" in state) ||
      typeof state.expiresAt !== "number" ||
      !Number.isSafeInteger(state.expiresAt) ||
      state.expiresAt < 0 ||
      !Number.isFinite(now) ||
      (state.state !== "active" &&
        state.state !== "released" &&
        state.state !== "expired" &&
        state.state !== "preempted")
    )
      reject();
    if (state.state === "preempted") throw new SyncPreempted();
    if (state.state !== "active" || now >= state.expiresAt || signal?.aborted === true)
      throw new SyncLeaseInvalid();
    return state.expiresAt;
  }

  private async untilTermination<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort = (): void => undefined;
    const stopped = new Promise<never>((_resolve, rejectOperation) => {
      abort = (): void => {
        rejectOperation(new SyncLeaseInvalid());
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      return await Promise.race([operation, stopped]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private validateRequest(planId: string, bytes: number): void {
    if (
      typeof planId !== "string" ||
      planId.length === 0 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0
    )
      reject();
    if (bytes > maxArchiveWireBytes) throw new SyncQuota();
  }

  private async canonicalReaderArchive(
    reader: ArchiveReader,
    signal: AbortSignal,
    leaseState: () => LeaseState,
  ): Promise<{ bytes: number; entries: ArchiveEntry[] }> {
    const owned = transferOwnedArchive(reader, signal);
    if (owned !== undefined) {
      const archive = await this.untilTermination(owned, signal);
      this.checkLease(leaseState, signal);
      return archive;
    }
    const archive: unknown = await this.untilTermination(reader.read(signal), signal);
    this.checkLease(leaseState, signal);
    return canonicalArchive(archive);
  }

  private async readArchive(
    reader: ArchiveReader,
    signal: AbortSignal,
    leaseState: () => LeaseState,
    bytes: number,
    supplied: number,
  ): Promise<ArchiveEntry[]> {
    const canonical = await this.canonicalReaderArchive(reader, signal, leaseState);
    if (!Number.isSafeInteger(canonical.bytes) || canonical.bytes < 0) reject();
    if (canonical.bytes > maxArchiveWireBytes) throw new SyncQuota();
    if (canonical.bytes !== bytes) reject();
    // Supplied files land in the workspace too, so they count against the same budgets.
    const total = payloadBytes(canonical.entries, supplied);
    const remaining = this.remainingStorage();
    if (!Number.isSafeInteger(remaining) || remaining < 0) reject();
    if (total > remaining) throw new SyncQuota();
    return canonical.entries;
  }

  private async stageManifest(
    plan: Plan,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    fence: number | undefined,
  ): Promise<{ commit(): boolean }> {
    this.checkLease(leaseState, signal);
    const commit = await this.untilTermination(
      this.publish(structuredClone(plan.manifest), plan.lease, leaseState, signal, fence),
      signal,
    );
    const candidate: unknown = commit;
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      !("commit" in candidate) ||
      typeof candidate.commit !== "function"
    )
      reject();
    return commit;
  }

  private canPublish(leaseState: () => LeaseState, signal: AbortSignal): boolean {
    try {
      this.checkLease(leaseState, signal);
      return true;
    } catch (error) {
      if (error instanceof SyncLeaseInvalid || error instanceof SyncPreempted) return false;
      throw error;
    }
  }

  /** The work yields the event loop, and an ended lease stops it at the next yield. */
  private pacer(leaseState: () => LeaseState, signal?: AbortSignal): WorkPacer {
    return new WorkPacer(() => {
      this.checkLease(leaseState, signal);
    });
  }

  private async prepareMutation(
    plan: Plan,
    entries: readonly ArchiveEntry[],
    bytes: number,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): Promise<void> {
    this.mutationFence = undefined;
    // Once admitted, even an apply that fails validation must remain unready after restart.
    this.beforeMutation?.(plan.lease);
    await validateArchive(plan, entries, bytes, this.pacer(leaseState, signal));
    this.checkLease(leaseState, signal);
    this.ready = false;
    this.generation += 1;
    this.needsInspection = true;
  }

  private async applyAndPublish(
    plan: Plan,
    entries: readonly ArchiveEntry[],
    supplied: SuppliedFiles,
    bytes: number,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): Promise<void> {
    await this.prepareMutation(plan, entries, bytes, leaseState, signal);
    const fence = this.mutationFence;
    const install = withChangedParents(
      plan.manifest,
      supplied.entries.length === 0 ? entries : [...entries, ...supplied.entries].sort(byteOrder),
      plan.response.remove,
    );
    // Without an offer the applier is called exactly as before, with no further argument.
    const offered = supplied.offer.passed;
    if (this.applier.applyBatch !== undefined) {
      const prepare: PrepareWorkspacePublication = async (active) => {
        const manifest = await this.stageManifest(plan, leaseState, active, fence);
        return {
          admit: (): boolean => this.canPublish(leaseState, active),
          commit: (commitSignal): Promise<void> => {
            this.checkLease(leaseState, commitSignal);
            if (!manifest.commit()) reject();
            return Promise.resolve();
          },
        };
      };
      await this.applier.applyBatch(plan.response.remove, install, signal, prepare, ...offered);
      return;
    }
    await this.untilTermination(this.applier.removeEntries(plan.response.remove, signal), signal);
    this.checkLease(leaseState, signal);
    const installed = this.applier.installEntries(install, signal, ...offered);
    await this.untilTermination(this.install.watch(installed), signal);
    const manifest = await this.stageManifest(plan, leaseState, signal, fence);
    this.checkLease(leaseState, signal);
    if (!manifest.commit()) reject();
  }

  // Runs before the mutation is admitted: a store failure leaves the workspace, its readiness and
  // its snapshot exactly as they were, and the consumed plan's successor asks for the bytes.
  private async readSupplied(
    plan: Plan,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): Promise<SuppliedFiles> {
    const { supplied = [], pin } = plan;
    let files: SuppliedFiles;
    try {
      files = await this.untilTermination(suppliedFiles(supplied, pin), signal);
      await validateSupplied(plan, files.entries, this.pacer(leaseState, signal));
    } catch (error) {
      if (error instanceof SyncLeaseInvalid) throw error;
      // The store failed the node, not the client: a fresh plan asks for the bytes instead.
      throw new SyncUnavailable();
    }
    this.checkLease(leaseState, signal);
    return files;
  }

  // Hashing and writing a large upload runs after the busy window, so it holds off no plan. The
  // ingest holds its blobs until the published manifest's set is retained again with them; when a
  // newer apply or an invalidation has meanwhile taken over the retained set, they are left
  // collectable instead.
  private async recordContent(
    plan: Plan,
    entries: readonly ArchiveEntry[],
    generation: number,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): Promise<void> {
    const store = this.content;
    if (store === undefined) return;
    const planned = new Map(plan.manifest.map((entry) => [entry.path, entry]));
    const uploaded = entries.flatMap(({ path, size, data }) => {
      const entry = planned.get(path);
      return entry?.type === "file" && size > 0 ? [{ sha256: entry.sha256, size, data }] : [];
    });
    if (uploaded.length === 0) return;
    try {
      const hold = await store.ingest(uploaded);
      try {
        if (this.generation === generation && this.canPublish(leaseState, signal))
          store.retain(manifestBlobs(plan.manifest));
      } finally {
        hold.release();
      }
    } catch {
      return;
    }
  }

  async apply(
    lease: string,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    planId: string,
    bytes: number,
    reader: ArchiveReader,
  ): Promise<{ applied: number; bytes: number }> {
    this.checkLease(leaseState, signal);
    this.validateRequest(planId, bytes);
    const pending = this.current;
    const supplied =
      pending?.response.planId === planId && pending.lease === lease
        ? suppliedBytes(pending.supplied ?? [])
        : 0;
    let entries: ArchiveEntry[];
    try {
      entries = await this.readArchive(reader, signal, leaseState, bytes, supplied);
    } catch (error) {
      try {
        this.checkLease(leaseState, signal);
      } catch (leaseError) {
        this.ready = false;
        this.needsInspection = true;
        throw leaseError;
      }
      throw error;
    }
    this.checkLease(leaseState, signal);
    const plan = this.current;
    if (plan?.response.planId === planId && plan.lease === lease && this.busy)
      throw new SyncUnavailable();
    if (
      plan?.response.planId !== planId ||
      plan.lease !== lease ||
      plan.generation !== this.generation
    )
      reject();
    this.checkLease(leaseState, signal);
    const generation = await this.applyBusy(plan, entries, bytes, leaseState, signal);
    await this.recordContent(plan, entries, generation, leaseState, signal);
    return { applied: entries.length, bytes };
  }

  /** Apply and publish the plan; returns the published generation. */
  private async applyBusy(
    plan: Plan,
    entries: readonly ArchiveEntry[],
    bytes: number,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): Promise<number> {
    this.busy = true;
    const idle = this.content?.busy();
    try {
      const none = (plan.supplied ?? []).length === 0;
      const supplied = none ? NOTHING_SUPPLIED : await this.readSupplied(plan, leaseState, signal);
      this.ready = false;
      await this.applyAndPublish(plan, entries, supplied, bytes, leaseState, signal);
      this.checkLease(leaseState, signal);
      this.snapshot = structuredClone(plan.manifest);
      this.stale = [];
      this.needsInspection = false;
      this.ready = true;
      recordPublished(this.content, plan.manifest, supplied.offer);
      return this.generation;
    } catch (error) {
      try {
        this.checkLease(leaseState, signal);
      } catch (leaseError) {
        this.ready = false;
        this.needsInspection = true;
        throw leaseError;
      }
      throw error;
    } finally {
      plan.pin?.release();
      idle?.();
      this.ids.delete(plan.response.planId);
      this.current = undefined;
      this.busy = false;
    }
  }
}
