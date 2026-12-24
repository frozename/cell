import type { StreamResult } from "@cell/contract";

import { Buffer } from "node:buffer";

import type { ExecOptions, StructuredExecResult } from "./types.js";

import { type ActionToolchain, deriveActionKey } from "./action-key.js";
import { rejected, runStructuredExec } from "./core.js";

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

// Accounts for the key and the result fields so that empty-output entries still consume budget.
const ENTRY_OVERHEAD_BYTES = 256;

function entryBytes(entry: CachedCheck): number {
  return ENTRY_OVERHEAD_BYTES + entry.stdout.byteLength + entry.stderr.byteLength;
}

function isPass(result: Readonly<StreamResult>): boolean {
  return result.rc === 0 && !result.timedOut;
}

function copy(entry: CachedCheck): CachedCheck {
  return {
    result: { ...entry.result },
    stdout: Uint8Array.from(entry.stdout),
    stderr: Uint8Array.from(entry.stderr),
  };
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** A bounded in-memory store of passing hermetic check results. It never holds a failure. */
export class CheckResultCache {
  private readonly entries = new Map<string, CachedCheck>();
  private readonly limits: CheckCacheLimits;
  private usedBytes = 0;

  constructor(limits: CheckCacheLimits) {
    if (!positiveInteger(limits.maxEntries) || !positiveInteger(limits.maxBytes)) {
      throw new RangeError("Check cache limits must be positive integers");
    }
    this.limits = { maxEntries: limits.maxEntries, maxBytes: limits.maxBytes };
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.usedBytes;
  }

  get maxBytes(): number {
    return this.limits.maxBytes;
  }

  get(key: string): CachedCheck | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return copy(entry);
  }

  /** Store a passing result. Returns false, and keeps nothing, for a failure or an oversized entry. */
  set(key: string, entry: CachedCheck): boolean {
    this.delete(key);
    if (!isPass(entry.result) || entryBytes(entry) > this.limits.maxBytes) return false;
    const stored = copy(entry);
    this.entries.set(key, stored);
    this.usedBytes += entryBytes(stored);
    this.evict();
    return true;
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.entries.delete(key);
    this.usedBytes -= entryBytes(entry);
  }

  private evict(): void {
    for (const key of this.entries.keys()) {
      if (this.entries.size <= this.limits.maxEntries && this.usedBytes <= this.limits.maxBytes) {
        return;
      }
      this.delete(key);
    }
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

interface Capture {
  readonly options: ExecOptions;
  entry(result: Readonly<StreamResult>): CachedCheck | undefined;
}

// Tees the output callbacks. Capture stops once the transcript exceeds what the cache could hold, so
// an uncacheable run never buffers more than the cache limit. Truncated runs are refused by the caller.
function capture(options: ExecOptions, maxBytes: number): Capture {
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  let bytes = 0;
  let cacheable = true;
  const keep = (chunks: Uint8Array[], chunk: Uint8Array): void => {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) cacheable = false;
    if (cacheable) chunks.push(Uint8Array.from(chunk));
  };
  return {
    options: {
      ...options,
      stdout: (chunk): void => {
        keep(stdout, chunk);
        options.stdout(chunk);
      },
      stderr: (retained, discarded): void => {
        keep(stderr, retained);
        options.stderr(retained, discarded);
      },
    },
    entry: (result) =>
      cacheable
        ? { result, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }
        : undefined,
  };
}

function actionKey(options: ExecOptions, cache: CheckCacheOptions): string | undefined {
  const { argv, cwd, env, stdin, timeoutS, outputMaxBytes } = options.args;
  return deriveActionKey({
    kind: options.kind,
    argv,
    cwd,
    env,
    stdin,
    limits: { ...options.limits, timeoutS, outputMaxBytes },
    toolchain: cache.toolchain,
    inputTreeDigest: cache.inputTreeDigest,
  });
}

function replay(options: ExecOptions, entry: CachedCheck): StructuredExecResult {
  if (entry.stdout.byteLength > 0) options.stdout(entry.stdout);
  if (entry.stderr.byteLength > 0) options.stderr(entry.stderr);
  return { ok: true, result: entry.result, outputLimited: false, retireSlot: false };
}

function shadowOutcome(
  cached: CachedCheck | undefined,
  fresh: CachedCheck | undefined,
): ShadowOutcome {
  if (cached === undefined) return "miss";
  const same =
    fresh?.result.rc === cached.result.rc &&
    fresh.result.timedOut === cached.result.timedOut &&
    Buffer.from(fresh.stdout).equals(cached.stdout) &&
    Buffer.from(fresh.stderr).equals(cached.stderr);
  return same ? "match" : "mismatch";
}

function freshEntry(run: StructuredExecResult, tee: Capture): CachedCheck | undefined {
  if (!run.ok || run.outputLimited || run.retireSlot) return undefined;
  return tee.entry(run.result);
}

/**
 * Run a check through the opt-in result cache. Without cache options, for any kind but check, for a
 * request the executor would refuse, or when the action key cannot be derived, this is exactly
 * runStructuredExec. Only a clean pass is recorded, so a cached failure is never served.
 */
export async function runCachedCheck(
  options: ExecOptions,
  cache?: CheckCacheOptions,
  disconnect?: AbortSignal,
): Promise<StructuredExecResult> {
  const doubtful =
    cache === undefined ||
    options.kind !== "check" ||
    options.signal.aborted ||
    disconnect?.aborted === true ||
    rejected(options) !== undefined;
  const key = doubtful ? undefined : actionKey(options, cache);
  if (cache === undefined || key === undefined) return await runStructuredExec(options, disconnect);
  const cached = cache.cache.get(key);
  if (cache.mode === "serve" && cached !== undefined) return replay(options, cached);
  const tee = capture(options, cache.cache.maxBytes);
  const run = await runStructuredExec(tee.options, disconnect);
  const fresh = freshEntry(run, tee);
  if (cache.mode === "shadow") cache.onShadow?.(shadowOutcome(cached, fresh));
  if (fresh === undefined) cache.cache.delete(key);
  else cache.cache.set(key, fresh);
  return run;
}
