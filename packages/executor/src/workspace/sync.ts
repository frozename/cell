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

export interface WorkspaceApplier {
  apply(
    uploads: readonly ArchiveEntry[],
    removes: readonly string[],
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface ArchiveReader {
  read(signal?: AbortSignal): Promise<{ bytes: number; entries: readonly ArchiveEntry[] }>;
}

interface Plan {
  lease: string;
  generation: number;
  leaseState: () => LeaseState;
  response: SyncPlanResponse;
  manifest: ManifestEntry[];
}

export class SyncReject extends Error {
  readonly code = "reject";

  constructor() {
    super("Invalid workspace synchronization");
  }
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
    !Number.isInteger(entry.mode) ||
    entry.mode < 0 ||
    entry.mode > 0o777 ||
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
  let expanded = 0;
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
    expanded += entry.size;
    if (expanded > 536870912) reject();
  }
  if (wanted.size !== 0 || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 536870912) reject();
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
  private readonly publish: (
    manifest: readonly ManifestEntry[],
    signal?: AbortSignal,
  ) => Promise<() => void>;

  constructor(
    now: () => number,
    nextId: () => string,
    applier: WorkspaceApplier,
    publish: (manifest: readonly ManifestEntry[], signal?: AbortSignal) => Promise<() => void>,
    initial: readonly ManifestEntry[] = [],
    ready = false,
  ) {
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
    if (this.busy) throw new SyncUnavailable();
    const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest: desired });
    this.checkLease(leaseState);
    if (!parsed.success) reject();
    if (this.needsInspection || inspected !== undefined) {
      const actual = SyncPlanRequestSchema.shape.args.safeParse({ manifest: inspected });
      if (!actual.success) reject();
      this.snapshot = actual.data.manifest;
      this.needsInspection = false;
    }
    const id = this.nextId();
    if (this.ids.has(id)) reject();
    const response = calculatePlan(this.snapshot, parsed.data.manifest, id);
    this.ids.add(id);
    this.current = {
      lease,
      generation: this.generation,
      leaseState,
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
      !Number.isFinite(state.expiresAt) ||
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

  async apply(
    lease: string,
    planId: string,
    bytes: number,
    reader: ArchiveReader,
    signal?: AbortSignal,
  ): Promise<{ applied: number; bytes: number }> {
    if (this.busy) throw new SyncUnavailable();
    const plan = this.current;
    if (
      plan?.response.planId !== planId ||
      plan.lease !== lease ||
      plan.generation !== this.generation
    )
      reject();
    this.checkLease(plan.leaseState, signal);
    this.current = undefined;
    this.busy = true;
    try {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 536870912) reject();
      const archive: unknown = await reader.read(signal);
      this.checkLease(plan.leaseState, signal);
      if (
        typeof archive !== "object" ||
        archive === null ||
        !("bytes" in archive) ||
        !("entries" in archive) ||
        archive.bytes !== bytes ||
        !Array.isArray(archive.entries)
      )
        reject();
      const raw: unknown[] = archive.entries;
      validateArchive(plan, raw as ArchiveEntry[], bytes);
      const entries = structuredClone(raw) as ArchiveEntry[];
      this.checkLease(plan.leaseState, signal);
      this.ready = false;
      this.generation += 1;
      this.needsInspection = true;
      await this.applier.apply(entries, plan.response.remove, signal);
      this.checkLease(plan.leaseState, signal);
      const commit = await this.publish(structuredClone(plan.manifest), signal);
      const candidate: unknown = commit;
      this.checkLease(plan.leaseState, signal);
      if (typeof candidate !== "function") reject();
      commit();
      this.checkLease(plan.leaseState, signal);
      this.snapshot = structuredClone(plan.manifest);
      this.needsInspection = false;
      this.ready = true;
      return { applied: entries.length, bytes };
    } catch (error) {
      try {
        this.checkLease(plan.leaseState, signal);
      } catch (leaseError) {
        this.ready = false;
        this.needsInspection = true;
        throw leaseError;
      }
      throw error;
    } finally {
      this.busy = false;
    }
  }
}
