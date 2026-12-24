import type { CacheTuple } from "@cell/executor";

import { Database, SQLiteError } from "bun:sqlite";

import type {
  DependencyCollectionClaim,
  DependencyRetentionStore,
} from "./dependency-retention-store.js";

import { invalidConfiguration } from "./node-service-error.js";

export interface DependencyRetentionOwner {
  readonly id: string;
  /**
   * The owner controls an isolated cache shared only by participants using this lease database
   * and the prepare pin protocol.
   * Remove only the claimed generation and its own residue. Report "removed" once that
   * generation is durably absent. A retry with the same claim must be safe even if an
   * interrupted attempt left work outstanding. Preserve anything of uncertain ownership.
   */
  remove(claim: DependencyCollectionClaim): Promise<"removed" | "unknown">;
}

export interface DependencyUsage {
  readonly bytes: number;
  readonly inodes: number;
}

/** Collection runs only above `high` (bytes or inodes) and stops once both are at or below `low`. */
export interface DependencyWatermarks {
  readonly high: DependencyUsage;
  readonly low: DependencyUsage;
}

export interface DependencyCollectionOptions {
  /** Report the entries collection would remove, least recently used first, and change nothing. */
  readonly dryRun?: boolean;
  readonly watermarks?: DependencyWatermarks;
}

export type DependencyCollectionCandidate = CacheTuple &
  DependencyUsage & { readonly lastUsedAtS: number };

export interface DependencyCollectionResult {
  readonly status: "complete" | "busy" | "below-watermark";
  readonly removed: number;
  readonly deferred: number;
  /** Set by a dry run only. */
  readonly candidates?: readonly DependencyCollectionCandidate[];
}

interface DependencyCollection {
  readonly collect: (
    minimumAgeS: number,
    options?: DependencyCollectionOptions,
  ) => Promise<DependencyCollectionResult>;
  readonly settled: () => Promise<void>;
}

const busy: DependencyCollectionResult = { status: "busy", removed: 0, deferred: 0 };

async function collect(
  store: DependencyRetentionStore,
  owner: DependencyRetentionOwner,
  cutoffS: number,
): Promise<DependencyCollectionResult> {
  let removed = 0;
  let deferred = 0;
  for (const tuple of store.candidates(owner.id, cutoffS)) {
    const claim = store.claim(tuple, owner.id, cutoffS);
    if (claim === undefined) continue;
    const { claimId } = claim;
    const outcome = await Promise.resolve()
      .then(() => owner.remove(claim))
      .catch(() => "unknown" as const);
    if (outcome === "removed" && store.complete(claimId)) removed++;
    else deferred++;
  }
  return { status: "complete", removed, deferred };
}

async function withCollectionLock(
  path: string,
  operation: () => Promise<DependencyCollectionResult>,
): Promise<DependencyCollectionResult> {
  // A separate SQLite lock leaves the catalogue writable while cleanup is in progress.
  // The OS releases it if the collector dies. The claims in the catalogue survive.
  using lock = new Database(path);
  lock.run("PRAGMA busy_timeout = 0");
  try {
    lock.run("BEGIN IMMEDIATE");
  } catch (error) {
    if (error instanceof SQLiteError && (error.errno & 0xff) === 5) return busy;
    throw error;
  }
  try {
    return await operation();
  } finally {
    lock.run("ROLLBACK");
  }
}

export function createDependencyCollection(
  store: DependencyRetentionStore,
  owner: DependencyRetentionOwner | undefined,
  now: () => number,
  closing: AbortSignal,
): DependencyCollection | undefined {
  if (owner === undefined) return undefined;
  if (owner.id.length === 0) throw invalidConfiguration("Dependency retention requires an owner");
  const lockPath = store.collectionLockPath();
  store.enable();
  let pending: Promise<DependencyCollectionResult> | undefined;
  return {
    collect: async (minimumAgeS): Promise<DependencyCollectionResult> => {
      if (!Number.isSafeInteger(minimumAgeS) || minimumAgeS < 0)
        throw new Error("Dependency collection minimum age must be a nonnegative integer");
      if (closing.aborted) throw new Error("Node service is closing");
      if (pending !== undefined) return busy;
      const cutoff = Math.max(Number.MIN_SAFE_INTEGER, now() - minimumAgeS);
      // Defer the callback until pending is visible, including to re-entrant owner code.
      pending = withCollectionLock(lockPath, () =>
        Promise.resolve().then(() => collect(store, owner, cutoff)),
      );
      try {
        return await pending;
      } finally {
        pending = undefined;
      }
    },
    settled: async (): Promise<void> => {
      await pending?.catch(() => undefined);
    },
  };
}
