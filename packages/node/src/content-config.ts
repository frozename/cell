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
