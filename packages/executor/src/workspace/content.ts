import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import { inByteOrder } from "./path-order.js";
import { entriesByPath } from "./plan.js";
import { WorkPacer } from "./work-pacer.js";

/** A blob named by its SHA-256 digest (64 lowercase hex characters) and its exact byte length. */
export interface ContentBlob {
  readonly sha256: string;
  readonly size: number;
}

/** Blobs held for one sync plan. GC must not delete a held blob until release. */
export interface ContentPin {
  /** The digests the store holds and pinned, a subset of those asked for. */
  readonly held: ReadonlySet<string>;
  /** Bytes of a held blob. The store verifies them against the digest before returning. */
  read(sha256: string): Promise<Uint8Array>;
  /**
   * The store's own file holding a held blob, for an applier that can clone it instead of writing
   * the bytes; undefined, or absent, when the store does not offer its files. Asked only after
   * read() verified the blob, while the pin still holds it.
   */
  source?(sha256: string): string | undefined;
  /** Idempotent. */
  release(): void;
}

/** How the supplied files of one apply reached the workspace. */
export interface ContentPlacements {
  /** Placed by sharing the store file's extents. */
  readonly reflink: number;
  /** Placed by writing their verified bytes. */
  readonly copy: number;
}

/** Blobs an ingest stored, held against collection until release. */
export interface ContentHold {
  /** Idempotent. Yields the event loop while it releases many blobs. */
  release(): Promise<void>;
}

/**
 * One lease's view of its client's content store, bound to that client and kind. It must never
 * consult another client's blobs, so what it reports holding reveals nothing about anyone else.
 */
export interface WorkspaceContentStore {
  /**
   * Find which of the blobs this client's store holds and pin them, in one atomic step. A plan
   * with many files calls it for one batch after another and holds every pin it returned.
   */
  pin(blobs: readonly ContentBlob[]): ContentPin;
  /**
   * Offer validated uploaded bytes. The store recomputes each digest and refuses a mismatch. The
   * stored blobs stay held until the returned hold is released; a failed ingest holds nothing.
   */
  ingest(blobs: readonly (ContentBlob & { readonly data: Uint8Array })[]): Promise<ContentHold>;
  /**
   * Reserve memory for the bytes one apply reads from the store, before the first is read; the
   * returned call gives it back and is idempotent. Undefined refuses the apply as unavailable. It
   * must answer at once and never wait for another reservation. Absent, nothing is reserved.
   */
  reserve?(bytes: number): (() => void) | undefined;
  /**
   * Record the blobs the published workspace manifest references, replacing the earlier set. The
   * event loop is yielded during the work. The earlier set stays held until the new one is held
   * whole, so a blob in both always has a holder. Calls take effect in the order they were made.
   */
  retain(blobs: readonly ContentBlob[]): Promise<void>;
  /**
   * Open a sync apply's busy window; the returned call closes it and is idempotent. Automatic
   * collection never starts while any window is open.
   */
  busy(): () => void;
  /**
   * Told how the supplied files of a published apply were placed. Called only for an apply whose
   * pin offered store files, so a store that offers none is never told anything.
   */
  placed?(placements: ContentPlacements): void;
}

export type FileEntry = Extract<ManifestEntry, { type: "file" }>;

export interface ContentPlan {
  readonly response: SyncPlanResponse;
  /** Planned files the node supplies from the store instead of the archive, by path order. */
  readonly supplied: readonly FileEntry[];
  readonly pin: PlanPin | undefined;
}

function storable(entry: ManifestEntry | undefined): entry is FileEntry {
  return entry?.type === "file" && entry.size > 0;
}

/**
 * The blob of each non-empty file, once, in digest order: neighbouring digests are neighbours in
 * a store's index too, which keeps a batch of them cheap.
 */
export async function blobsOf(
  entries: readonly ManifestEntry[],
  pacer: WorkPacer,
): Promise<ContentBlob[]> {
  const byDigest = new KeyedMap<string, ContentBlob>();
  for (const entry of entries) {
    if (storable(entry)) byDigest.set(entry.sha256, { sha256: entry.sha256, size: entry.size });
    await pacer.spend(0);
  }
  const blobs: ContentBlob[] = [];
  for (const digest of await inByteOrder(byDigest.keys(), pacer)) {
    const blob = byDigest.get(digest);
    if (blob !== undefined) blobs.push(blob);
    await pacer.spend(0);
  }
  return blobs;
}

/** Blobs asked for in one call to the store, which answers it in one synchronous step. */
const PIN_BATCH = 1024;
/** What pinning or releasing one blob costs, so that every full batch ends in a yield. */
const PIN_COST = 1024;

/** What one plan holds in the store: a pin for each batch, used as one. */
export class PlanPin implements Pick<ContentPin, "held" | "read" | "source"> {
  readonly held = new KeyedSet<string>();
  /** The bytes of the held blobs, each counted once however many paths name it. */
  bytes = 0;
  private readonly pins: ContentPin[] = [];
  private readonly pinOf = new KeyedMap<string, ContentPin>();

  /** Takes over the pin of `asked`, whose digests no earlier pin was asked for. */
  add(pin: ContentPin, asked: readonly ContentBlob[]): void {
    this.pins.push(pin);
    for (const { sha256, size } of asked) {
      if (!pin.held.has(sha256)) continue;
      this.held.add(sha256);
      this.bytes += size;
      this.pinOf.set(sha256, pin);
    }
  }

  async read(sha256: string): Promise<Uint8Array> {
    const pin = this.pinOf.get(sha256);
    if (pin === undefined) throw new Error("Blob is not pinned");
    return await pin.read(sha256);
  }

  source(sha256: string): string | undefined {
    return this.pinOf.get(sha256)?.source?.(sha256);
  }

  /** Releases everything, yielding the event loop between batches. Idempotent and never rejects. */
  async release(): Promise<void> {
    const pacer = new WorkPacer(() => undefined);
    for (const pin of this.pins) {
      try {
        pin.release();
      } catch {
        // A blob held for longer than needed is only collected later; the plan is over either way.
      }
      await pacer.spend(pin.held.size * PIN_COST);
    }
  }
}

/** Pins what the store holds; undefined when the store fails. A throw leaves nothing pinned. */
async function pinHeld(
  store: WorkspaceContentStore,
  files: readonly FileEntry[],
  pacer: WorkPacer,
): Promise<PlanPin | undefined> {
  const blobs = await blobsOf(files, pacer);
  const pinned = new PlanPin();
  for (let start = 0; start < blobs.length; start += PIN_BATCH) {
    const batch = blobs.slice(start, start + PIN_BATCH);
    try {
      pinned.add(store.pin(batch), batch);
    } catch {
      await pinned.release();
      return undefined;
    }
    try {
      await pacer.spend(batch.length * PIN_COST);
    } catch (error) {
      await pinned.release();
      throw error;
    }
  }
  return pinned;
}

/** The plan without the files `pin` holds; undefined when it holds none of them. */
async function suppliedPlan(
  response: SyncPlanResponse,
  candidates: readonly FileEntry[],
  pin: PlanPin,
  pacer: WorkPacer,
): Promise<ContentPlan | undefined> {
  const supplied: FileEntry[] = [];
  const omitted = new KeyedSet<string>();
  for (const entry of candidates) {
    if (pin.held.has(entry.sha256)) {
      supplied.push(entry);
      omitted.add(entry.path);
    }
    await pacer.spend(0);
  }
  if (supplied.length === 0) return undefined;
  const need: string[] = [];
  for (const path of response.need) {
    if (!omitted.has(path)) need.push(path);
    await pacer.spend(0);
  }
  return { response: { ...response, need }, supplied, pin };
}

/**
 * FindMissing planning: a needed file whose digest this client's store already holds leaves
 * `need` and is supplied by the node, so the client uploads only the absent digests. Without a
 * store the response is returned as is. A store failure only costs the saving. The event loop is
 * yielded between batches, and a throw at a yield leaves nothing pinned.
 */
export async function planWithContent(
  response: SyncPlanResponse,
  manifest: readonly ManifestEntry[],
  store: WorkspaceContentStore | undefined,
  pacer: WorkPacer,
): Promise<ContentPlan> {
  const unchanged = { response, supplied: [], pin: undefined };
  if (store === undefined) return unchanged;
  const planned = await entriesByPath(manifest, pacer);
  const candidates: FileEntry[] = [];
  for (const path of response.need) {
    const entry = planned.get(path);
    if (storable(entry)) candidates.push(entry);
    await pacer.spend(0);
  }
  if (candidates.length === 0) return unchanged;
  const pin = await pinHeld(store, candidates, pacer);
  if (pin === undefined) return unchanged;
  try {
    const plan = await suppliedPlan(response, candidates, pin, pacer);
    if (plan !== undefined) return plan;
  } catch (error) {
    await pin.release();
    throw error;
  }
  await pin.release();
  return unchanged;
}

export function suppliedBytes(supplied: readonly FileEntry[]): number {
  return supplied.reduce((total, { size }) => total + size, 0);
}
