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
 * Seconds between automatic content collections; falls back to CELL_CONTENT_COLLECT_INTERVAL_S,
 * otherwise the node never collects on its own.
 */
export function resolveContentCollectIntervalS(
  configured: number | undefined,
  source?: EnvSource,
): number | undefined {
  return positive(
    configured,
    readEnv("CELL_CONTENT_COLLECT_INTERVAL_S", source),
    "Content collection interval seconds",
  );
}
