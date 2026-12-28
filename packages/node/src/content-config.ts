import { type EnvSource, readEnv } from "@cell/executor";

import { invalidConfiguration } from "./node-service-error.js";

function positive(
  configured: number | undefined,
  raw: string | undefined,
  what: string,
): number | undefined {
  const value =
    configured ?? (raw === undefined ? undefined : /^\d+$/u.test(raw) ? Number(raw) : Number.NaN);
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw invalidConfiguration(`${what} must be a positive safe integer`);
  }
  return value;
}

/** Bytes one content store root may index; falls back to CELL_CONTENT_MAX_BYTES, otherwise unbounded. */
export function resolveContentMaxBytes(
  configured: number | undefined,
  source?: EnvSource,
): number | undefined {
  return positive(configured, readEnv("CELL_CONTENT_MAX_BYTES", source), "Content store max bytes");
}

/** The disk one stored blob takes at least, whatever its size: a file occupies whole blocks. */
const BLOB_DISK_BYTES = 4096;

/** The least a cap allows, so that a small one still holds the small files it has bytes for. */
const MIN_BLOB_LIMIT = 4096;

/**
 * The blobs a store root capped at `maxBytes` may index, undefined without a cap. The cap itself
 * keeps counting only the blobs' bytes, so a root whose files average 4 KiB or more holds exactly
 * what it did, and the files of any other take at most about the cap again.
 */
export function contentBlobLimit(maxBytes: number | undefined): number | undefined {
  if (maxBytes === undefined) return undefined;
  return Math.max(MIN_BLOB_LIMIT, Math.floor(maxBytes / BLOB_DISK_BYTES));
}

/**
 * The longest collection interval one timer can wait: a timer delay past 2^31 - 1 ms is clamped to
 * 1 ms by the runtime, which would turn a rare schedule into a loop.
 */
export const MAX_CONTENT_COLLECT_INTERVAL_S = Math.floor((2 ** 31 - 1) / 1000);

/**
 * Seconds between automatic content collections, at most MAX_CONTENT_COLLECT_INTERVAL_S; falls back
 * to CELL_CONTENT_COLLECT_INTERVAL_S, otherwise the node never collects on its own.
 */
export function resolveContentCollectIntervalS(
  configured: number | undefined,
  source?: EnvSource,
): number | undefined {
  const what = "Content collection interval seconds";
  const value = positive(configured, readEnv("CELL_CONTENT_COLLECT_INTERVAL_S", source), what);
  if (value !== undefined && value > MAX_CONTENT_COLLECT_INTERVAL_S) {
    throw invalidConfiguration(`${what} must be at most ${String(MAX_CONTENT_COLLECT_INTERVAL_S)}`);
  }
  return value;
}

/**
 * Whether sync may install a file the store supplies by sharing the store file's extents; falls
 * back to CELL_CONTENT_REFLINK, otherwise off.
 */
export function resolveContentReflink(
  configured: boolean | undefined,
  source?: EnvSource,
): boolean {
  return configured ?? readEnv("CELL_CONTENT_REFLINK", source) === "1";
}
