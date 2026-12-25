import type { ManifestEntry } from "@cell/contract";

import type { InspectedEntry } from "./inspection.js";
import type { RevalidationRow } from "./revalidation.js";

export interface ArchiveEntry {
  path: string;
  type: string;
  size: number;
  mtime: string;
  mode: number;
  data: Uint8Array;
  sparse: boolean;
  /** Raw wire target. WorkspaceSync validates it only by matching the planned link. */
  link?: string;
}

/** The content store's own file for one supplied entry: a regular file holding exactly its bytes. */
export interface ContentSource {
  /** Absolute path on this host. */
  readonly file: string;
  /** The entry's planned SHA-256, 64 lowercase hex characters. */
  readonly sha256: string;
}

/**
 * The store files behind a batch's supplied entries, by entry path. It is built by WorkspaceSync
 * from the plan's pin, never from the archive, so no uploaded entry can name a host file. An
 * applier may place such an entry by sharing the file's extents (a reflink, never a hard link)
 * instead of writing the entry's bytes, provided it verifies the placed file against the digest
 * and gives it the entry's mode, owner and mtime as it does a written one. An applier that
 * cannot, or whose clone fails, writes the entry's bytes as for any other entry.
 */
export interface SuppliedContent {
  readonly sources: ReadonlyMap<string, ContentSource>;
  /** Report how many of the sources were placed by sharing extents, once the entries are applied. */
  placed(reflinked: number): void;
}

/** Lease expiration is expressed in milliseconds since the Unix epoch. */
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
 * A durable publisher must also consume the current unready generation passed as
 * the fence, rejecting missing or stale fences under that same synchronization.
 */
export interface WorkspacePublisher {
  (
    manifest: readonly ManifestEntry[],
    lease: string,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    fence?: number,
  ): Promise<{ commit(): boolean }>;
  readonly markUnready?: (lease: string) => number;
}

/** Stage the manifest and return the synchronous admission check for tree publication. */
export type PrepareWorkspacePublication = (signal: AbortSignal) => Promise<{
  admit(): boolean;
  commit(signal: AbortSignal): Promise<void>;
}>;

/**
 * Remove old entries before installing replacements. Extraction must use no-follow,
 * workspace-confined semantics. Both calls must stop mutating when the lease signal aborts.
 */
export interface WorkspaceApplier {
  /** Confined, read-only inspection under exclusive access. With file hints, nonmatching files may be reported as stale instead of hashed. */
  inspect?(
    signal: AbortSignal,
    wanted?: readonly Pick<ManifestEntry, "path" | "size">[],
  ): Promise<readonly InspectedEntry[]>;
  /**
   * Confined, read-only, unhinted inspection under exclusive access that hashes every file and,
   * unlike inspect, also reports each protected component (".git", "node_modules") as a protected
   * row without descending into it, and each hardlinked file as a hardlink row.
   */
  inspectComplete?(signal: AbortSignal): Promise<readonly RevalidationRow[]>;
  /** Recursive removal of protected descendants in stale directories is not yet supported. */
  removeEntries(paths: readonly string[], signal?: AbortSignal): Promise<void>;
  /** `supplied` is passed only when the content store offers its files for some of the entries. */
  installEntries(
    entries: readonly ArchiveEntry[],
    signal?: AbortSignal,
    supplied?: SuppliedContent,
  ): Promise<void>;
  /**
   * Stage entries without changing the workspace, then run the optional prepare hook.
   * Immediately before authorizing publication, call its admission check. False
   * discards the stage without changing the tree or committing the manifest.
   * The operation must stop mutating and settle promptly when signal aborts.
   * Keep exclusive writer access from the first mutation through the manifest commit.
   * For Linux, atomicity means no in-unit process can observe a partially published
   * tree during the pause, not that failures roll back published entries.
   * `supplied` is passed only when the content store offers its files for some of the entries.
   */
  applyBatch?(
    remove: readonly string[],
    entries: readonly ArchiveEntry[],
    signal: AbortSignal,
    prepare: PrepareWorkspacePublication,
    supplied?: SuppliedContent,
  ): Promise<void>;
}

export interface ArchiveReader {
  read(signal?: AbortSignal): Promise<{ bytes: number; entries: readonly ArchiveEntry[] }>;
}

export type WorkspaceTaintReason =
  "protected-component" | "escaping-symlink" | "hardlink" | "special-file" | "setuid";

export type WorkspaceUnprovenReason =
  | "inspector-failed"
  | "inspector-timeout"
  | "budget-exceeded"
  | "manifest-unreadable"
  | "publish-pending";

/**
 * The outcome of revalidating a retained workspace tree before a new lease binds it.
 * The manifest is always recomputed from disk by the no-follow helper; a stored
 * manifest is only compared against, never trusted.
 */
export type WorkspaceRevalidation =
  | { readonly verdict: "clean"; readonly manifest: readonly ManifestEntry[] }
  | {
      readonly verdict: "drift";
      readonly manifest: readonly ManifestEntry[];
      /** On-disk paths the manifest cannot represent; the first sync must remove them. */
      readonly stale?: readonly string[];
    }
  | { readonly verdict: "tainted"; readonly reason: WorkspaceTaintReason; readonly path: string }
  | { readonly verdict: "unproven"; readonly reason: WorkspaceUnprovenReason };

export interface WorkspaceRevalidationRequest {
  readonly leaseId: string;
  /** The stored manifest; parsed here and never trusted. */
  readonly manifest: unknown;
  /** Member directories with a managed node_modules view; the root view is always managed. */
  readonly managedViews: readonly string[];
}
