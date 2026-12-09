import { type ManifestEntry, SyncPlanRequestSchema, type SyncPlanResponse } from "@cell/contract";
import { createHash } from "node:crypto";

import { paxMilliseconds } from "./mtime.js";
import { calculatePlan } from "./plan.js";

export interface ArchiveEntry {
  path: string;
  type: string;
  size: number;
  mtime: string;
  mode: number;
  data: Uint8Array;
  sparse: boolean;
  link?: string;
}

export interface LeaseState {
  state: "active" | "released" | "expired" | "preempted";
  expiresAt: number;
}

/**
 * Stages a snapshot without publishing it. The returned commit must atomically
 * recheck the given lease and signal with publication, and return false or throw
 * without publishing if the lease is inactive, expired or the signal is aborted.
 * The lease lifecycle and commit must share the synchronization that makes that
 * check and publication indivisible. Staging must never publish on its own.
 */
export type WorkspacePublisher = (
  manifest: readonly ManifestEntry[],
  lease: string,
  leaseState: () => LeaseState,
  signal: AbortSignal,
) => Promise<{ commit(): boolean }>;

/** Remove old entries before installing replacements. Both calls must stop mutating when the lease signal aborts. */
export interface WorkspaceApplier {
  removeEntries(paths: readonly string[], signal?: AbortSignal): Promise<void>;
  installEntries(entries: readonly ArchiveEntry[], signal?: AbortSignal): Promise<void>;
}

export interface ArchiveReader {
  read(signal?: AbortSignal): Promise<{ bytes: number; entries: readonly ArchiveEntry[] }>;
}

interface Plan {
  lease: string;
  generation: number;
  response: SyncPlanResponse;
  manifest: ManifestEntry[];
}

export class SyncReject extends Error {
  readonly code = "reject";

  constructor() {
    super("Invalid workspace synchronization");
  }
}

export class SyncQuota extends Error {
  readonly code = "quota";
}

export class SyncUnavailable extends Error {
  readonly code = "unavailable";
}

export class SyncPreempted extends Error {
  readonly code = "preempted";
}

export class SyncLeaseInvalid extends Error {
  readonly code = "lease_invalid";
}

function reject(): never {
  throw new SyncReject();
}

function validateEntry(entry: ArchiveEntry, planned: ManifestEntry): void {
  const sparse: unknown = entry.sparse;
  if (
    (entry.type !== "file" && entry.type !== "directory" && entry.type !== "symlink") ||
    entry.type !== planned.type ||
    sparse !== false ||
    typeof entry.mtime !== "string" ||
    (planned.type !== "symlink" &&
      (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777)) ||
    entry.size !== planned.size ||
    (planned.type !== "symlink" && entry.mode !== planned.mode) ||
    !(entry.data instanceof Uint8Array) ||
    entry.data.length !== entry.size ||
    (planned.type === "symlink" && entry.link !== planned.link)
  ) {
    reject();
  }
  try {
    if (paxMilliseconds(entry.mtime) !== BigInt(planned.mtime)) reject();
  } catch {
    reject();
  }
  if (planned.type === "file") {
    const bytes = Buffer.from(entry.data);
    const content = bytes.toString("latin1");
    if (
      createHash("sha256").update(bytes).digest("hex") !== planned.sha256 ||
      /(?<![A-Za-z0-9_-])(?:ll_agt_|ghp_|gho_)[A-Za-z0-9_]{20,}/u.test(content) ||
      /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/u.test(content)
    )
      reject();
  }
}

function validateArchive(plan: Plan, entries: readonly ArchiveEntry[], bytes: number): void {
  const wanted = new Set(plan.response.need);
  const manifest = new Map(plan.manifest.map((entry) => [entry.path, entry]));
  if (!Array.isArray(entries)) reject();
  for (const value of entries as unknown[]) {
    if (
      typeof value !== "object" ||
      value === null ||
      !("path" in value) ||
      typeof value.path !== "string"
    )
      reject();
    const entry = value as ArchiveEntry;
    const expected = manifest.get(entry.path);
    if (!wanted.delete(entry.path) || expected === undefined) reject();
    validateEntry(entry, expected);
  }
  if (wanted.size !== 0 || !Number.isSafeInteger(bytes) || bytes < 0) reject();
}

function manifestInput(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return (value as unknown[]).map((item) => {
    if (typeof item !== "object" || item === null) return item;
    const entry = item as ManifestEntry;
    const type = entry.type;
    return {
      path: entry.path,
      type,
      size: entry.size,
      mtime: entry.mtime,
      mode: type === "symlink" ? 0 : entry.mode,
      ...(type === "file" ? { sha256: entry.sha256 } : {}),
      ...(type === "symlink" ? { link: entry.link } : {}),
    };
  });
}

function canonicalArchive(value: unknown): { bytes: number; entries: ArchiveEntry[] } {
  try {
    if (
      typeof value !== "object" ||
      value === null ||
      !("bytes" in value) ||
      !("entries" in value) ||
      !Array.isArray(value.entries)
    )
      reject();
    const entries = (value.entries as unknown[]).map((item) => {
      if (typeof item !== "object" || item === null) reject();
      const entry = item as ArchiveEntry;
      const data = entry.data;
      const link = entry.link;
      if (!(data instanceof Uint8Array)) reject();
      return {
        path: entry.path,
        type: entry.type,
        size: entry.size,
        mtime: entry.mtime,
        mode: entry.mode,
        sparse: entry.sparse,
        ...(link === undefined ? {} : { link }),
        data: new Uint8Array(data),
      };
    });
    return { bytes: value.bytes as number, entries };
  } catch {
    return reject();
  }
}

export class WorkspaceSync {
  private current: Plan | undefined;
  private readonly ids = new Set<string>();
  private snapshot: ManifestEntry[];
  private generation = 0;
  private ready: boolean;
  private busy = false;
  private needsInspection = false;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly applier: WorkspaceApplier;
  private readonly publish: WorkspacePublisher;
  private readonly remainingStorage: () => number;

  constructor(
    now: () => number,
    nextId: () => string,
    applier: WorkspaceApplier,
    publish: WorkspacePublisher,
    initial: readonly ManifestEntry[] = [],
    ready = false,
    remainingStorage: () => number = () => Number.MAX_SAFE_INTEGER,
  ) {
    this.remainingStorage = remainingStorage;
    this.now = now;
    this.nextId = nextId;
    this.applier = applier;
    this.publish = publish;
    this.snapshot = structuredClone([...initial]);
    this.ready = ready;
  }

  isReady(): boolean {
    return this.ready;
  }

  plan(
    lease: string,
    leaseState: () => LeaseState,
    desired: ManifestEntry[],
    inspected?: ManifestEntry[],
  ): SyncPlanResponse {
    this.checkLease(leaseState);
    let input: unknown;
    try {
      input = manifestInput(desired);
    } catch {
      return reject();
    }
    const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest: input });
    if (!parsed.success) reject();
    let inspectedInput: unknown;
    try {
      inspectedInput = manifestInput(inspected);
    } catch {
      return reject();
    }
    if (this.busy) throw new SyncUnavailable();
    if (this.needsInspection || inspected !== undefined) {
      const actual = SyncPlanRequestSchema.shape.args.safeParse({
        manifest: inspectedInput,
      });
      if (!actual.success) reject();
      this.snapshot = actual.data.manifest;
      this.needsInspection = false;
    }
    const id = this.nextId();
    if (this.ids.has(id)) reject();
    let response: SyncPlanResponse;
    try {
      response = calculatePlan(this.snapshot, parsed.data.manifest, id);
    } catch {
      return reject();
    }
    this.ids.add(id);
    this.current = {
      lease,
      generation: this.generation,
      response,
      manifest: parsed.data.manifest,
    };
    return structuredClone(response);
  }

  invalidate(): void {
    if (this.busy) throw new SyncUnavailable();
    this.generation += 1;
    this.needsInspection = true;
  }

  private checkLease(query: () => LeaseState, signal?: AbortSignal): void {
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

  private validateRequest(lease: string, planId: string, bytes: number): Plan | undefined {
    if (
      typeof planId !== "string" ||
      planId.length === 0 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0
    )
      reject();
    if (bytes > 536870912) throw new SyncQuota();
    const plan = this.current;
    if (plan?.response.planId === planId && plan.lease === lease) {
      const total = plan.manifest
        .filter((entry) => plan.response.need.includes(entry.path))
        .reduce((sum, entry) => sum + entry.size, 0);
      const remaining = this.remainingStorage();
      if (!Number.isSafeInteger(remaining) || remaining < 0) reject();
      if (total > 536870912 || total > remaining) throw new SyncQuota();
    }
    return plan;
  }

  private async readArchive(
    reader: ArchiveReader,
    signal: AbortSignal,
    leaseState: () => LeaseState,
    bytes: number,
  ): Promise<ArchiveEntry[]> {
    const archive: unknown = await this.untilTermination(reader.read(signal), signal);
    this.checkLease(leaseState, signal);
    const canonical = canonicalArchive(archive);
    if (!Number.isSafeInteger(canonical.bytes) || canonical.bytes < 0) reject();
    if (canonical.bytes > 536870912) throw new SyncQuota();
    if (canonical.bytes !== bytes) reject();
    return canonical.entries;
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
    const plan = this.validateRequest(lease, planId, bytes);
    if (this.busy) {
      await this.readArchive(reader, signal, leaseState, bytes);
      throw new SyncUnavailable();
    }
    if (
      plan?.response.planId !== planId ||
      plan.lease !== lease ||
      plan.generation !== this.generation
    )
      reject();
    this.checkLease(leaseState, signal);
    this.busy = true;
    this.ready = false;
    try {
      const entries = await this.readArchive(reader, signal, leaseState, bytes);
      validateArchive(plan, entries, bytes);
      this.checkLease(leaseState, signal);
      this.ready = false;
      this.generation += 1;
      this.needsInspection = true;
      await this.untilTermination(this.applier.removeEntries(plan.response.remove, signal), signal);
      this.checkLease(leaseState, signal);
      await this.untilTermination(this.applier.installEntries(entries, signal), signal);
      this.checkLease(leaseState, signal);
      const commit = await this.untilTermination(
        this.publish(structuredClone(plan.manifest), lease, leaseState, signal),
        signal,
      );
      const candidate: unknown = commit;
      this.checkLease(leaseState, signal);
      if (
        typeof candidate !== "object" ||
        candidate === null ||
        !("commit" in candidate) ||
        typeof candidate.commit !== "function"
      )
        reject();
      if (!commit.commit()) reject();
      this.checkLease(leaseState, signal);
      this.snapshot = structuredClone(plan.manifest);
      this.needsInspection = false;
      this.ready = true;
      return { applied: entries.length, bytes };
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
      this.current = undefined;
      this.busy = false;
    }
  }
}
