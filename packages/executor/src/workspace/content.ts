import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import type { ArchiveEntry } from "./sync-types.js";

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
  /** Offer validated uploaded bytes. The store recomputes each digest and refuses a mismatch. */
  ingest(blobs: readonly (ContentBlob & { readonly data: Uint8Array })[]): Promise<void>;
  /** Record the blobs the published workspace manifest references, replacing the earlier set. */
  retain(blobs: readonly ContentBlob[]): void;
}

type FileEntry = Extract<ManifestEntry, { type: "file" }>;

export interface ContentPlan {
  readonly response: SyncPlanResponse;
  /** Planned files the node supplies from the store instead of the archive, by path order. */
  readonly supplied: readonly FileEntry[];
  readonly pin: ContentPin | undefined;
}

/** Non-empty planned files whose bytes go into the store once the snapshot is published. */
export function manifestBlobs(_manifest: readonly ManifestEntry[]): ContentBlob[] {
  return [];
}

export function planWithContent(
  response: SyncPlanResponse,
  _manifest: readonly ManifestEntry[],
  _store: WorkspaceContentStore | undefined,
): ContentPlan {
  return { response, supplied: [], pin: undefined };
}

export function suppliedBytes(_supplied: readonly FileEntry[]): number {
  return 0;
}

export function suppliedEntries(
  _supplied: readonly FileEntry[],
  _pin: ContentPin | undefined,
): Promise<ArchiveEntry[]> {
  return Promise.resolve([]);
}
