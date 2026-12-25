import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import type { ArchiveEntry } from "./sync-types.js";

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

/** Archive entries for the supplied files, read from the plan's pinned blobs. */
export async function suppliedEntries(
  supplied: readonly FileEntry[],
  pin: ContentPin | undefined,
): Promise<ArchiveEntry[]> {
  if (pin === undefined) return [];
  const entries: ArchiveEntry[] = [];
  for (const { path, size, mtime, mode, sha256 } of supplied) {
    const data = await pin.read(sha256);
    entries.push({ path, type: "file", size, mtime: paxTime(mtime), mode, data, sparse: false });
  }
  return entries;
}
