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
}

export interface WorkspaceApplier {
  apply(uploads: readonly ArchiveEntry[], removes: readonly string[]): Promise<void>;
}

export interface ArchiveReader {
  read(): Promise<{ bytes: number; entries: readonly ArchiveEntry[] }>;
}

interface Plan {
  lease: string;
  generation: number;
  expires: number;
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

export class SyncLeaseInvalid extends Error {
  readonly code = "lease_invalid";
}

function reject(): never {
  throw new SyncReject();
}

function validateEntry(entry: ArchiveEntry, planned: ManifestEntry): void {
  if (
    (entry.type !== "file" && entry.type !== "directory") ||
    entry.type !== planned.type ||
    entry.sparse ||
    entry.size !== planned.size ||
    entry.mode !== planned.mode ||
    entry.data.length !== entry.size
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
  for (const entry of entries) {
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
  private readonly publish: (manifest: readonly ManifestEntry[]) => Promise<void>;

  constructor(
    now: () => number,
    nextId: () => string,
    applier: WorkspaceApplier,
    publish: (manifest: readonly ManifestEntry[]) => Promise<void>,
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
    expires: number,
    desired: ManifestEntry[],
    inspected?: ManifestEntry[],
  ): SyncPlanResponse {
    if (this.busy) throw new SyncUnavailable();
    const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest: desired });
    if (this.now() >= expires) throw new SyncLeaseInvalid();
    if (!parsed.success) reject();
    if (this.needsInspection) {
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
      expires,
      response,
      manifest: parsed.data.manifest,
    };
    return structuredClone(response);
  }

  async apply(
    lease: string,
    planId: string,
    bytes: number,
    reader: ArchiveReader,
  ): Promise<{ applied: number; bytes: number }> {
    if (this.busy) throw new SyncUnavailable();
    const plan = this.current;
    if (
      plan?.response.planId !== planId ||
      plan.lease !== lease ||
      plan.generation !== this.generation
    )
      reject();
    if (this.now() >= plan.expires) throw new SyncLeaseInvalid();
    this.current = undefined;
    this.busy = true;
    try {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 536870912) reject();
      const archive = structuredClone(await reader.read());
      if (this.now() >= plan.expires) throw new SyncLeaseInvalid();
      if (archive.bytes !== bytes) reject();
      validateArchive(plan, archive.entries, bytes);
      this.ready = false;
      this.generation += 1;
      this.needsInspection = true;
      await this.applier.apply(archive.entries, plan.response.remove);
      await this.publish(structuredClone(plan.manifest));
      this.snapshot = structuredClone(plan.manifest);
      this.needsInspection = false;
      this.ready = true;
      return { applied: archive.entries.length, bytes };
    } finally {
      this.busy = false;
    }
  }
}
