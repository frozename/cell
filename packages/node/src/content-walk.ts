import type { Database } from "bun:sqlite";

/** No bound: more than any index holds. */
export const UNBOUNDED = Number.MAX_SAFE_INTEGER;

/** A blob no holder references, by its row key. */
export interface Unreferenced {
  readonly id: number;
  readonly namespace: string;
  readonly size: number;
  readonly file: string;
}

export interface WalkBounds {
  /** Stop once this many blobs are chosen. */
  readonly limit: number;
  /** Stop at the first blob that brings the bytes chosen to at least this many. */
  readonly bytes: number;
  /** Do not stop for the bytes before this many blobs are chosen; none when absent. */
  readonly blobs?: number | undefined;
  /** Examine at most this many indexed blobs, referenced ones included. */
  readonly scan: number;
}

export interface Walk {
  readonly chosen: Unreferenced[];
  /** The bytes of the blobs chosen. */
  freed: number;
  examined: number;
  /** The row key of the last blob examined; where the walk started when it examined none. */
  last: number;
}

// The rows one statement reads. The walk stops as soon as a bound is met, so it reads the index in
// small steps instead of asking one query for everything that could qualify.
const STEP = 64;

/** Whether the blobs chosen free the bytes and the places asked for. */
export function frees(
  walk: Walk,
  { bytes, blobs = 0 }: Pick<WalkBounds, "blobs" | "bytes">,
): boolean {
  return walk.freed >= bytes && walk.chosen.length >= blobs;
}

function met(walk: Walk, bounds: WalkBounds): boolean {
  return walk.chosen.length >= bounds.limit || frees(walk, bounds) || walk.examined >= bounds.scan;
}

function walkRange(db: Database, walk: Walk, bounds: WalkBounds, low: number, high: number): void {
  const read = db.query<Unreferenced & { held: number }, [number, number, number]>(
    `SELECT b.rowid AS id, b.namespace, b.size, b.file, EXISTS (
       SELECT 1 FROM content_refs r WHERE r.namespace = b.namespace AND r.sha256 = b.sha256
     ) AS held
     FROM content_blobs b WHERE b.rowid > ? AND b.rowid <= ? ORDER BY b.rowid LIMIT ?`,
  );
  let after = low;
  while (!met(walk, bounds)) {
    const want = Math.min(STEP, bounds.scan - walk.examined);
    const rows = read.all(after, high, want);
    for (const { held, ...blob } of rows) {
      if (met(walk, bounds)) return;
      walk.examined += 1;
      walk.last = blob.id;
      if (held !== 0) continue;
      walk.chosen.push(blob);
      walk.freed += blob.size;
    }
    if (rows.length < want) return;
    after = walk.last;
  }
}

/**
 * Choose unreferenced blobs in index order, oldest first, starting after row key `from` and
 * continuing from the start of the index up to `from` once the end is reached. The work is bounded
 * by `scan` rows whatever the index holds: a blob a holder references costs one examined row and is
 * passed over. The caller runs it inside the transaction that unindexes what it chose.
 */
export function walkUnreferenced(db: Database, from: number, bounds: WalkBounds): Walk {
  const walk: Walk = { chosen: [], freed: 0, examined: 0, last: from };
  walkRange(db, walk, bounds, from, UNBOUNDED);
  walkRange(db, walk, bounds, 0, from);
  return walk;
}
