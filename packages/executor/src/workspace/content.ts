import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import type { ArchiveEntry, ContentSource, SuppliedContent } from "./sync-types.js";

import { paxTime } from "./parent-times.js";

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
  /** Idempotent. */
  release(): void;
}

/**
 * One lease's view of its client's content store, bound to that client and kind. It must never
 * consult another client's blobs, so what it reports holding reveals nothing about anyone else.
 */
export interface WorkspaceContentStore {
  /** Find which of the blobs this client's store holds and pin them, in one atomic step. */
  pin(blobs: readonly ContentBlob[]): ContentPin;
  /**
   * Offer validated uploaded bytes. The store recomputes each digest and refuses a mismatch. The
   * stored blobs stay held until the returned hold is released; a failed ingest holds nothing.
   */
  ingest(blobs: readonly (ContentBlob & { readonly data: Uint8Array })[]): Promise<ContentHold>;
  /** Record the blobs the published workspace manifest references, replacing the earlier set. */
  retain(blobs: readonly ContentBlob[]): void;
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

type FileEntry = Extract<ManifestEntry, { type: "file" }>;

export interface ContentPlan {
  readonly response: SyncPlanResponse;
  /** Planned files the node supplies from the store instead of the archive, by path order. */
  readonly supplied: readonly FileEntry[];
  readonly pin: ContentPin | undefined;
}

function storable(entry: ManifestEntry | undefined): entry is FileEntry {
  return entry?.type === "file" && entry.size > 0;
}

function blobsOf(entries: readonly FileEntry[]): ContentBlob[] {
  const unique = new Map(entries.map(({ sha256, size }) => [sha256, { sha256, size }]));
  return [...unique.values()];
}

/** Non-empty planned files whose bytes go into the store once the snapshot is published. */
export function manifestBlobs(manifest: readonly ManifestEntry[]): ContentBlob[] {
  return blobsOf(manifest.filter(storable));
}

/**
 * FindMissing planning: a needed file whose digest this client's store already holds leaves
 * `need` and is supplied by the node, so the client uploads only the absent digests. Without a
 * store the response is returned as is. A store failure only costs the saving.
 */
export function planWithContent(
  response: SyncPlanResponse,
  manifest: readonly ManifestEntry[],
  store: WorkspaceContentStore | undefined,
): ContentPlan {
  const unchanged = { response, supplied: [], pin: undefined };
  if (store === undefined) return unchanged;
  const planned = new Map(manifest.map((entry) => [entry.path, entry]));
  const candidates = response.need.map((path) => planned.get(path)).filter(storable);
  if (candidates.length === 0) return unchanged;
  let pin: ContentPin;
  try {
    pin = store.pin(blobsOf(candidates));
  } catch {
    return unchanged;
  }
  const supplied = candidates.filter(({ sha256 }) => pin.held.has(sha256));
  if (supplied.length === 0) {
    pin.release();
    return unchanged;
  }
  const omitted = new Set(supplied.map(({ path }) => path));
  return {
    response: { ...response, need: response.need.filter((path) => !omitted.has(path)) },
    supplied,
    pin,
  };
}

export function suppliedBytes(supplied: readonly FileEntry[]): number {
  return supplied.reduce((total, { size }) => total + size, 0);
}

/** The store files offered to an applier for one apply, and how it said it placed them. */
export interface ContentOffer {
  /**
   * What the applier is passed after its other arguments: nothing when the store offers no file,
   * so that it is then called exactly as it was before there were offers.
   */
  readonly passed: readonly SuppliedContent[];
  /**
   * How the offered files were placed; undefined when none was offered. A file counts as shared
   * only if the applier reported it, and never more files than were offered.
   */
  placements(): ContentPlacements | undefined;
}

function offerSources(sources: ReadonlyMap<string, ContentSource>): ContentOffer {
  if (sources.size === 0) return { passed: [], placements: () => undefined };
  let reported = 0;
  const content: SuppliedContent = {
    sources,
    placed(reflinked): void {
      reported = reflinked;
    },
  };
  return {
    passed: [content],
    placements(): ContentPlacements {
      const reflink =
        Number.isSafeInteger(reported) && reported > 0 ? Math.min(reported, sources.size) : 0;
      return { reflink, copy: sources.size - reflink };
    },
  };
}

/** The supplied files of one apply: their entries, and the offer of the store files for them. */
export interface SuppliedFiles {
  readonly entries: ArchiveEntry[];
  readonly offer: ContentOffer;
}

export const NOTHING_SUPPLIED: SuppliedFiles = { entries: [], offer: offerSources(new Map()) };

// The lookup is only a saving: the verified bytes are already in hand, so a store that cannot name
// its file costs that entry its clone and nothing else.
function sourceOf(pin: ContentPin, sha256: string): string | undefined {
  try {
    return pin.source?.(sha256);
  } catch {
    return undefined;
  }
}

/**
 * Archive entries for the supplied files, read from the plan's pinned blobs, and the store's own
 * file for each blob it offers. Every entry carries its verified bytes whether or not a file is
 * offered, so an applier that does not clone installs exactly what it would without the offer.
 */
export async function suppliedFiles(
  supplied: readonly FileEntry[],
  pin: ContentPin | undefined,
): Promise<SuppliedFiles> {
  if (pin === undefined) return NOTHING_SUPPLIED;
  const entries: ArchiveEntry[] = [];
  const sources = new Map<string, ContentSource>();
  for (const { path, size, mtime, mode, sha256 } of supplied) {
    const data = await pin.read(sha256);
    entries.push({ path, type: "file", size, mtime: paxTime(mtime), mode, data, sparse: false });
    const file = sourceOf(pin, sha256);
    if (typeof file === "string") sources.set(path, { file, sha256 });
  }
  return { entries, offer: offerSources(sources) };
}

function retainPublished(store: WorkspaceContentStore, manifest: readonly ManifestEntry[]): void {
  try {
    store.retain(manifestBlobs(manifest));
  } catch {
    return;
  }
}

function reportPlaced(store: WorkspaceContentStore, offer: ContentOffer): void {
  const placements = offer.placements();
  if (placements === undefined) return;
  try {
    store.placed?.(placements);
  } catch {
    return;
  }
}

/**
 * Tells the store what a published snapshot references and how the files it offered were placed.
 * The store is a transfer saving and the counts are for the operator: a failure of either must not
 * undo the published snapshot. Runs in the busy window before the plan's pin is released, so the
 * blobs the store supplied pass from the pin to the workspace holder with no moment in which
 * nothing holds them. Placements are told only here, once the snapshot is published: a batch that
 * failed placed nothing that stays.
 */
export function recordPublished(
  store: WorkspaceContentStore | undefined,
  manifest: readonly ManifestEntry[],
  offer: ContentOffer,
): void {
  if (store === undefined) return;
  retainPublished(store, manifest);
  reportPlaced(store, offer);
}
