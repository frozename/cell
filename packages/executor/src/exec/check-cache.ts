import type { StreamResult } from "@cell/contract";

import { KeyedSet } from "@cell/contract/untrusted";
import { Buffer } from "node:buffer";

import type { InspectedEntry } from "../workspace/inspection.js";
import type { RevalidationRow } from "../workspace/revalidation.js";
import type { ExecOptions, StructuredExecResult } from "./types.js";

import { type InspectionSlot, unboundedInspection } from "../workspace/inspection-slot.js";
import { SyncLeaseInvalid } from "../workspace/sync-errors.js";
import { checkedInspection, isCheckedInspection } from "../workspace/validated.js";
import { WorkPacer } from "../workspace/work-pacer.js";
import {
  type ActionDependencyView,
  type ActionToolchain,
  deriveActionKey,
  deriveInputTreeDigest,
} from "./action-key.js";
import { childEnv, execErrors, rejected, runStructuredExec } from "./core.js";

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
  /**
   * shadow runs every check and compares it with the cached result; serve replays a cached pass.
   * A served hit stops the whole unit as a fresh check does, but spawns nothing: it does not
   * recreate per-exec scratch, mark exec phases or write workspace files. Serve only checks whose
   * single effect is their result. A hit replays the recorded stdout, then the recorded stderr, one
   * chunk each, with the recorded timings: the original interleaving of the two streams is not
   * kept, and shadow comparison ignores it.
   */
  readonly mode: "shadow" | "serve";
  /**
   * The image, OS and architecture must agree with the platform the unit's dependency preparer
   * reports, and a unit without a preparer is never cached. The unit reports no Bun version, so
   * bun is the caller's assertion; it is keyed, and the mounted dependency view's prepare key
   * covers it as well.
   */
  readonly toolchain: ActionToolchain;
  /** The client or tenant the lease serves. A shared cache never serves one scope to another. */
  readonly scope: string;
  /** Shadow mode only: how the fresh result compared with the cached one. A throw is ignored. */
  readonly onShadow?: (outcome: ShadowOutcome) => void;
  /** Bounds the inspections that run at once; absent means that nothing does. */
  readonly inspectionSlot?: InspectionSlot;
}

interface Capture {
  readonly options: ExecOptions;
  entry(result: Readonly<StreamResult>): CachedCheck | undefined;
}

/** Joins the chunks of one channel, so that what is held follows their bytes and not their number. */
class Transcript {
  private buffer = new Uint8Array();
  private length = 0;

  append(chunk: Uint8Array): void {
    const length = this.length + chunk.byteLength;
    if (length > this.buffer.byteLength) {
      const grown = new Uint8Array(Math.max(length, 2 * this.length));
      grown.set(this.recorded());
      this.buffer = grown;
    }
    this.buffer.set(chunk, this.length);
    this.length = length;
  }

  recorded(): Uint8Array {
    return this.buffer.subarray(0, this.length);
  }
}

// Tees the output callbacks. A run is not recorded once its transcript exceeds what the cache could
// hold or a part of it was discarded; what was captured is then let go, and nothing more is kept.
function capture(options: ExecOptions, maxBytes: number): Capture {
  let kept: Record<"stdout" | "stderr", Transcript> | undefined = {
    stdout: new Transcript(),
    stderr: new Transcript(),
  };
  let bytes = 0;
  const keep = (channel: "stdout" | "stderr", chunk: Uint8Array): void => {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) kept = undefined;
    kept?.[channel].append(chunk);
  };
  return {
    options: {
      ...options,
      stdout: (chunk): void => {
        keep("stdout", chunk);
        options.stdout(chunk);
      },
      stderr: (retained, discarded): void => {
        if (discarded === undefined) keep("stderr", retained);
        else kept = undefined;
        options.stderr(retained, discarded);
      },
    },
    entry: (result) =>
      kept && { result, stdout: kept.stdout.recorded(), stderr: kept.stderr.recorded() },
  };
}

// A mounted view with no recorded manifest digest is known only by its prepare inputs, which a
// refill that does not reproduce exactly keeps, so the run is not cached.
function dependencyView(options: ExecOptions): ActionDependencyView | null | undefined {
  const dependencies = options.unit.dependencies;
  if (dependencies === undefined) return null;
  try {
    const views = dependencies.currentViews();
    if (views === null) return null;
    const { namespace, cacheKey, manifestSha256, members } = views;
    if (manifestSha256 === undefined) return undefined;
    return { namespace, cacheKey, manifestSha256, members: [...members] };
  } catch {
    return undefined;
  }
}

// A preparer may throw while it does not know its platform: the Linux one learns the image's
// architecture from the lease's first prepare. The run is then not cached.
function platformAgrees(options: ExecOptions, toolchain: ActionToolchain): boolean {
  try {
    const platform = options.unit.dependencies?.platform;
    return (
      platform?.imageDigest === toolchain.imageDigest &&
      platform.os === toolchain.os &&
      platform.arch === toolchain.arch
    );
  } catch {
    return false;
  }
}

// A dependency view is bind-mounted read-only on node_modules at the workspace root and in each
// member, over an empty mount point directory. Those mount points are the only protected rows a
// cacheable tree may hold: a .git anywhere, or any other or non-empty node_modules, is content the
// digest cannot see, so the check runs.
function mountpoints(
  rows: readonly RevalidationRow[],
  dependencies: ActionDependencyView | null,
): string[] | undefined {
  const allowed = new KeyedSet<string>(["node_modules"]);
  for (const member of dependencies?.members ?? []) {
    if (member !== ".") allowed.add(`${member}/node_modules`);
  }
  const found: string[] = [];
  for (const row of rows) {
    if (row.type === "hardlink") return undefined;
    if (row.type !== "protected") continue;
    if (row.node !== "directory" || !row.empty || !allowed.has(row.path)) return undefined;
    found.push(row.path);
  }
  return found;
}

function ordinary(rows: readonly RevalidationRow[]): InspectedEntry[] {
  const entries = rows.filter(
    (row): row is InspectedEntry => row.type !== "protected" && row.type !== "hardlink",
  );
  return isCheckedInspection(rows) ? checkedInspection(entries) : entries;
}

// The tree is inspected at check time, not taken from the last sync: an earlier exec in the lease,
// or a reused workspace, may have changed files since. Inspection hashes every file and reports the
// protected components a sync inspection leaves out; a unit that cannot report them is not cached.
// A disconnect ends the wait for a slot; an inspection that runs belongs to the lease and goes on.
async function inputTreeDigest(
  options: ExecOptions,
  dependencies: ActionDependencyView | null,
  slot: InspectionSlot = unboundedInspection,
  disconnect?: AbortSignal,
): Promise<string | undefined> {
  const { signal } = options;
  const waits = disconnect === undefined ? signal : AbortSignal.any([signal, disconnect]);
  const applier = options.unit.workspaceApplier;
  if (applier?.inspectComplete === undefined) return undefined;
  const inspectComplete = applier.inspectComplete.bind(applier);
  try {
    return await slot(waits, async () => {
      const rows = await inspectComplete(signal);
      const mounts = mountpoints(rows, dependencies);
      if (mounts === undefined) return undefined;
      const pacer = new WorkPacer(() => {
        if (signal.aborted) throw new SyncLeaseInvalid();
      });
      return await deriveInputTreeDigest(ordinary(rows), pacer, mounts);
    });
  } catch {
    return undefined;
  }
}

// Undefined, which disables the cache for this run, when any input cannot be established.
async function actionKey(
  options: ExecOptions,
  cache: CheckCacheOptions,
  disconnect: AbortSignal | undefined,
): Promise<string | undefined> {
  const { argv, cwd, stdin, timeoutS, outputMaxBytes } = options.args;
  const dependencies = dependencyView(options);
  if (dependencies === undefined || !platformAgrees(options, cache.toolchain)) return undefined;
  const tree = await inputTreeDigest(options, dependencies, cache.inspectionSlot, disconnect);
  if (tree === undefined || options.signal.aborted) return undefined;
  return deriveActionKey({
    kind: options.kind,
    argv,
    cwd,
    env: childEnv(options),
    stdin,
    limits: { ...options.limits, timeoutS, outputMaxBytes },
    toolchain: cache.toolchain,
    inputTreeDigest: tree,
    scope: cache.scope,
    dependencies,
  });
}

async function stopsUnit(options: ExecOptions): Promise<boolean> {
  try {
    await options.unit.kill();
    return true;
  } catch {
    return false;
  }
}

// A fresh check ends by stopping the whole unit; a served hit does the same before replaying, and a
// unit that cannot be proven stopped is refused exactly as a fresh run would be.
async function replay(options: ExecOptions, entry: CachedCheck): Promise<StructuredExecResult> {
  if (!(await stopsUnit(options))) {
    return { ok: false, error: execErrors.unavailable, outputLimited: false, retireSlot: true };
  }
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

function report(cache: CheckCacheOptions, outcome: ShadowOutcome): void {
  try {
    cache.onShadow?.(outcome);
  } catch {
    // A diagnostic hook must not cost the caller the exec result or the cache update.
  }
}

function freshEntry(run: StructuredExecResult, tee: Capture): CachedCheck | undefined {
  if (!run.ok || run.outputLimited || run.retireSlot) return undefined;
  return tee.entry(run.result);
}

/**
 * Run a check through the opt-in result cache. Without cache options, for any kind but check, for a
 * request the executor would refuse, or when the action key cannot be derived, this is exactly
 * runStructuredExec. Only a clean pass is recorded, so a cached failure is never served. The caller
 * runs no other exec or sync on the lease meanwhile: the key describes the tree inspected before
 * the check, and the unit's inspector requires exclusive access.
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
  const key = doubtful ? undefined : await actionKey(options, cache, disconnect);
  if (cache === undefined || key === undefined) return await runStructuredExec(options, disconnect);
  const cached = cache.cache.get(key);
  if (cache.mode === "serve" && cached !== undefined) return await replay(options, cached);
  const tee = capture(options, cache.cache.maxBytes);
  const run = await runStructuredExec(tee.options, disconnect);
  const fresh = freshEntry(run, tee);
  if (fresh === undefined) cache.cache.delete(key);
  else cache.cache.set(key, fresh);
  if (cache.mode === "shadow") report(cache, shadowOutcome(cached, fresh));
  return run;
}
