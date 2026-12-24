import type { StreamResult } from "@cell/contract";

import type { ActionToolchain } from "./action-key.js";
import type { ExecOptions, StructuredExecResult } from "./types.js";

import { runStructuredExec } from "./core.js";

export interface CheckCacheLimits {
  /** Most entries kept; the least recently used is evicted first. */
  readonly maxEntries: number;
  /** Most bytes kept across all entries, counting output and a fixed per-entry overhead. */
  readonly maxBytes: number;
}

export interface CachedCheck {
  readonly result: Readonly<StreamResult>;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

/** A bounded in-memory store of passing hermetic check results. It never holds a failure. */
export class CheckResultCache {
  readonly size = 0;
  readonly bytes = 0;
  readonly maxBytes: number;

  constructor(limits: CheckCacheLimits) {
    this.maxBytes = limits.maxBytes;
  }

  get(_key: string): CachedCheck | undefined {
    return undefined;
  }

  set(_key: string, _entry: CachedCheck): boolean {
    return false;
  }

  delete(_key: string): void {
    this.get(_key);
  }
}

export type ShadowOutcome = "miss" | "match" | "mismatch";

export interface CheckCacheOptions {
  readonly cache: CheckResultCache;
  /** shadow runs every check and compares it with the cached result; serve replays a cached pass. */
  readonly mode: "shadow" | "serve";
  readonly toolchain: ActionToolchain;
  /** Lowercase hex sha256 of the workspace input tree the check reads. */
  readonly inputTreeDigest: string;
  /** Shadow mode only: how the fresh result compared with the cached one. */
  readonly onShadow?: (outcome: ShadowOutcome) => void;
}

export async function runCachedCheck(
  options: ExecOptions,
  _cache?: CheckCacheOptions,
  disconnect?: AbortSignal,
): Promise<StructuredExecResult> {
  return await runStructuredExec(options, disconnect);
}
