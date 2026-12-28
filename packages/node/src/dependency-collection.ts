import type { CacheTuple } from "@cell/executor";

import { Database, SQLiteError } from "bun:sqlite";

import type {
  DependencyAddress,
  DependencyCollectionClaim,
  RetentionCandidate,
  UnrecordedDependencyEntry,
} from "./dependency-retention-store.js";

import { DependencyRetentionStore } from "./dependency-retention-store.js";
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
  /**
   * Find the entries on disk that `accounted` does not know, and change nothing. Leave out an entry
   * that is being published, is mounted, or whose state is uncertain. Collection records what it
   * returns, so each entry then waits for its minimum age and is removed by a claim like any other.
   */
  unrecorded?(
    accounted: (address: DependencyAddress) => boolean,
  ): Promise<readonly UnrecordedDependencyEntry[]>;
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

/** `client` is empty for an entry that was found in the cache without a record. */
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
const belowWatermark: DependencyCollectionResult = {
  status: "below-watermark",
  removed: 0,
  deferred: 0,
};

function bound(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function usage(value: unknown): value is DependencyUsage {
  return typeof value === "object" && value !== null && "bytes" in value && "inodes" in value;
}

/** Embedders may call from JavaScript, so the shape is checked too. */
function checkedWatermarks(watermarks: unknown): void {
  if (watermarks === undefined) return;
  const { high, low }: { high?: unknown; low?: unknown } =
    typeof watermarks === "object" && watermarks !== null ? watermarks : {};
  if (
    !usage(high) ||
    !usage(low) ||
    ![high.bytes, high.inodes, low.bytes, low.inodes].every(bound) ||
    low.bytes > high.bytes ||
    low.inodes > high.inodes
  )
    throw new Error("Invalid dependency collection watermarks");
}

function within(usage: DependencyUsage, limit: DependencyUsage): boolean {
  return usage.bytes <= limit.bytes && usage.inodes <= limit.inodes;
}

/** Tracks usage as entries go; without watermarks every candidate is wanted. */
function budget(
  initial: DependencyUsage,
  watermarks: DependencyWatermarks | undefined,
): { done: () => boolean; release: (size: DependencyUsage) => void } {
  if (watermarks === undefined) return { done: () => false, release: () => undefined };
  let usage = initial;
  return {
    done: (): boolean => within(usage, watermarks.low),
    release: (size): void => {
      usage = { bytes: usage.bytes - size.bytes, inodes: usage.inodes - size.inodes };
    },
  };
}

function byLastUse(left: RetentionCandidate, right: RetentionCandidate): number {
  if (left.lastUsedAtS !== right.lastUsedAtS) return left.lastUsedAtS - right.lastUsedAtS;
  return `${left.namespace}${left.cacheKey}` < `${right.namespace}${right.cacheKey}` ? -1 : 1;
}

/** Counts what a run would record as if it had, and writes nothing. */
function dryRun(
  store: DependencyRetentionStore,
  owner: DependencyRetentionOwner,
  found: readonly UnrecordedDependencyEntry[],
  cutoffS: number,
  watermarks: DependencyWatermarks | undefined,
): DependencyCollectionResult {
  const usage = [store.usage(), ...found].reduce((sum, { bytes, inodes }) => ({
    bytes: sum.bytes + bytes,
    inodes: sum.inodes + inodes,
  }));
  if (watermarks !== undefined && within(usage, watermarks.high)) return belowWatermark;
  const remaining = budget(usage, watermarks);
  const candidates: DependencyCollectionCandidate[] = [];
  const unrecorded = found
    .map((entry) => DependencyRetentionStore.candidate(entry))
    .filter(({ lastUsedAtS }) => lastUsedAtS <= cutoffS);
  for (const candidate of [...store.candidates(owner.id, cutoffS), ...unrecorded].sort(byLastUse)) {
    if (remaining.done()) break;
    const { client, namespace, cacheKey, bytes, inodes, lastUsedAtS } = candidate;
    candidates.push({ client, namespace, cacheKey, bytes, inodes, lastUsedAtS });
    remaining.release(candidate);
  }
  return { status: "complete", removed: 0, deferred: 0, candidates };
}

async function unrecorded(
  store: DependencyRetentionStore,
  owner: DependencyRetentionOwner,
): Promise<readonly UnrecordedDependencyEntry[]> {
  return (await owner.unrecorded?.((address) => store.accounted(address))) ?? [];
}

async function collect(
  store: DependencyRetentionStore,
  owner: DependencyRetentionOwner,
  cutoffS: number,
  watermarks: DependencyWatermarks | undefined,
): Promise<DependencyCollectionResult> {
  for (const entry of await unrecorded(store, owner)) store.adopt(owner.id, entry);
  const usage = store.usage();
  if (watermarks !== undefined && within(usage, watermarks.high)) return belowWatermark;
  const remaining = budget(usage, watermarks);
  let removed = 0;
  let deferred = 0;
  for (const candidate of store.candidates(owner.id, cutoffS)) {
    if (remaining.done()) break;
    const claim = store.claim(candidate, owner.id, cutoffS);
    if (claim === undefined) continue;
    const { claimId } = claim;
    const outcome = await Promise.resolve()
      .then(() => owner.remove(claim))
      .catch(() => "unknown" as const);
    if (outcome === "removed" && store.complete(claimId)) {
      removed++;
      remaining.release(candidate);
    } else deferred++;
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
  const assertOpen = (): void => {
    if (closing.aborted) throw new Error("Node service is closing");
  };
  return {
    collect: async (minimumAgeS, options = {}): Promise<DependencyCollectionResult> => {
      if (!Number.isSafeInteger(minimumAgeS) || minimumAgeS < 0)
        throw new Error("Dependency collection minimum age must be a nonnegative integer");
      const { watermarks } = options;
      checkedWatermarks(watermarks);
      assertOpen();
      const cutoff = Math.max(Number.MIN_SAFE_INTEGER, now() - minimumAgeS);
      if (options.dryRun === true) {
        const found = await unrecorded(store, owner);
        assertOpen();
        return dryRun(store, owner, found, cutoff, watermarks);
      }
      if (pending !== undefined) return busy;
      // Defer the callback until pending is visible, including to re-entrant owner code.
      pending = withCollectionLock(lockPath, () =>
        Promise.resolve().then(() => collect(store, owner, cutoff, watermarks)),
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
