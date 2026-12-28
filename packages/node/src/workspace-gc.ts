import type { GcResponse } from "@cell/contract";
import type { WorkspaceTreeUsage } from "@cell/executor";

import { SQLiteError } from "bun:sqlite";

import type { DataPlaneVerbHandlers } from "./data-plane/types.js";
import type { StoredLease } from "./lease-schema.js";
import type { LeaseStore } from "./lease-store.js";
import type { GcCandidate, PurgeCandidate, ReclaimCandidate } from "./workspace-gc-store.js";

import { type AdmissionThresholds, isCount, isNonnegative } from "./admission-gates.js";
import { errors } from "./data-plane/result.js";
import { isText } from "./lease-schema.js";
import { collectOrphans, collectStaleClaims } from "./workspace-gc-adoption.js";
import { collectInflightMoves } from "./workspace-gc-moves.js";
import { collectQuarantined, STUCK_RETRIES_PER_PASS } from "./workspace-gc-quarantine.js";
import {
  add,
  canAdd,
  type Collection,
  type GcBackend,
  measureForRemoval,
  type Observers,
} from "./workspace-gc-shared.js";
import { collectUnused } from "./workspace-gc-unused.js";

export type { WorkspaceGcDiagnostic } from "./workspace-gc-shared.js";

export type WorkspaceRetentionPolicy = { readonly retainS: number; readonly minRetainS: number };
type SharedOptions = {
  readonly store: LeaseStore;
  /** Resolve only the backend that owns this lease's original storage, not a fallback root. */
  readonly resolveBackend: (lease: StoredLease) => GcBackend | undefined;
  readonly policy: WorkspaceRetentionPolicy;
  /** Opt-in lifecycle-retention proof collection; off leaves host and schema behavior unchanged. */
  readonly reclaimProofs?: boolean;
} & Observers;
export type CollectWorkspacesOptions = SharedOptions & {
  readonly client: string;
  readonly signal: AbortSignal;
};
type PressureSample = { readonly freeDiskGiB: number; readonly freeInodesPct: number };
export type CollectUnderPressureOptions = SharedOptions & {
  readonly thresholds: Pick<AdmissionThresholds, "minDiskGiB" | "minInodesPct">;
  readonly measure: () => Promise<PressureSample>;
  readonly signal: AbortSignal;
};

function validateRetention({ retainS, minRetainS }: WorkspaceRetentionPolicy): void {
  if (!isCount(retainS) || !isCount(minRetainS) || minRetainS > retainS)
    throw new TypeError("Invalid workspace retention policy");
}

async function attempt(
  { store, scope, signal, resolveBackend, onDiagnostic, onEvent }: Collection,
  { id, receipt, lease }: GcCandidate,
  total: GcResponse,
): Promise<{ attempted: boolean; usage?: WorkspaceTreeUsage }> {
  const backend = resolveBackend(lease);
  if (backend?.measureWorkspaceTree === undefined || backend.removeWorkspaceTree === undefined)
    return { attempted: false };
  const measure = backend.measureWorkspaceTree.bind(backend);
  const measurement =
    receipt.state === "claimed"
      ? await measureForRemoval(
          store,
          id,
          () => measure(id),
          () => onDiagnostic?.({ kind: "measurement-failed", leaseId: id }),
        )
      : undefined;
  if (signal.aborted) return { attempted: false };
  if (receipt.state === "claimed" && measurement === undefined) {
    store.recordPurgeFailure(id);
    return { attempted: false };
  }
  const usage = store.prepareRemoval(id, scope, measurement);
  if (usage === undefined || !canAdd(total, usage)) return { attempted: false };
  try {
    await backend.removeWorkspaceTree(id);
  } catch {
    // Keep the pre-removal receipt: the backend may already have unlinked part of the tree.
    onDiagnostic?.({ kind: "removal-failed", leaseId: id });
    store.recordPurgeFailure(id);
    return { attempted: true };
  }
  const credited = store.finishRemoval(id);
  if (credited === undefined) return { attempted: true };
  onEvent?.(credited.event);
  return { attempted: true, usage: credited.usage };
}

/** Whether a pressure pass has nothing left to do; without a pressure check it never has. */
async function relieved(
  signal: AbortSignal,
  pressure: (() => Promise<boolean>) | undefined,
): Promise<boolean> {
  return pressure !== undefined && (!(await pressure()) || signal.aborted);
}

async function collectRetained(
  input: Collection,
  total: GcResponse,
  pressure?: () => Promise<boolean>,
): Promise<GcResponse> {
  let sum = total;
  let sample = true;
  let after: PurgeCandidate | undefined;
  let stuckRetries = 0;
  const aborted = (): boolean => input.signal.aborted;
  while (!aborted()) {
    if (sample && (await relieved(input.signal, pressure))) break;
    const candidate = input.store.claimRetained(input.scope, after);
    if (candidate === "legacy-units-unproven") {
      input.onDiagnostic?.({ kind: candidate });
      break;
    }
    if (candidate === undefined) break;
    after = candidate;
    if (candidate.stuck && ++stuckRetries > STUCK_RETRIES_PER_PASS) continue;
    const { attempted, usage } = await attempt(input, candidate, sum);
    sample = attempted;
    sum = add(sum, usage);
  }
  return sum;
}

async function proveReclaim(input: Collection, candidate: ReclaimCandidate): Promise<boolean> {
  const backend = input.resolveBackend(candidate.lease);
  if (backend?.proveWorkspaceReclaim === undefined) return false;
  try {
    await backend.proveWorkspaceReclaim(candidate.id);
    return true;
  } catch {
    input.onDiagnostic?.({ kind: "removal-failed", leaseId: candidate.id });
    return false;
  }
}

async function collectReclaimProofs(input: Collection, total: GcResponse): Promise<GcResponse> {
  if (!input.reclaimProofs) return total;
  let after: ReclaimCandidate | undefined;
  while (!input.signal.aborted) {
    const candidate = input.store.nextReclaimProof(input.scope, after);
    if (candidate === undefined) break;
    after = candidate;
    if (await proveReclaim(input, candidate)) {
      input.store.recordReclaimProof(candidate.id, input.scope);
    }
  }
  return total;
}

function withReclaimProofs(input: Collection): Collection {
  if (!input.reclaimProofs) return input;
  try {
    input.store.ensureReclaimProofs();
    return input;
  } catch (error) {
    // Object creation races retention maintenance in another process. Proof collection is
    // best-effort maintenance and must never turn an otherwise successful GC pass down.
    if (!(error instanceof SQLiteError) || (error.errno & 0xff) !== 5) throw error;
    return { ...input, reclaimProofs: false };
  }
}

async function collect(
  options: Collection,
  pressure?: () => Promise<boolean>,
): Promise<GcResponse> {
  const input = withReclaimProofs(options);
  const zero = { removed: 0, bytes: 0, inodes: 0 };
  // Expired move reservations clear first, so this pass already sees their names.
  await collectInflightMoves(input);
  const retained = await collectRetained(input, zero, pressure);
  const quarantined = await collectQuarantined(input, retained);
  const orphans = await collectOrphans(input, quarantined);
  const stale = await collectStaleClaims(input, orphans);
  // Before the proofs, which a slot binding that stays would fail.
  await collectUnused(input);
  return await collectReclaimProofs(input, stale);
}

export async function collectWorkspaces(options: CollectWorkspacesOptions): Promise<GcResponse> {
  validateRetention(options.policy);
  if (!isText(options.client)) throw new TypeError("Invalid workspace GC client");
  return await collect({
    ...options,
    store: options.store.workspaceGc,
    reuse: options.store.workspaceReuse({ retainS: options.policy.retainS }),
    scope: { client: options.client, retainS: options.policy.retainS },
    reclaimProofs: options.reclaimProofs === true,
  });
}

/** Compose with the other structured verbs at the authenticated data-plane boundary. */
export function createGcHandler(
  options: SharedOptions,
  fallback?: DataPlaneVerbHandlers["structured"],
): DataPlaneVerbHandlers["structured"] {
  validateRetention(options.policy);
  return async (request, context) => {
    if (request.verb !== "gc")
      return fallback === undefined
        ? { ok: false, error: errors.implementation }
        : await fallback(request, context);
    return {
      ok: true,
      reply: await collectWorkspaces({
        ...options,
        client: context.lease.client,
        signal: context.signal,
      }),
    };
  };
}

function pressureCheck({
  thresholds,
  measure,
}: CollectUnderPressureOptions): () => Promise<boolean> {
  const { minDiskGiB, minInodesPct } = thresholds;
  if (
    (minDiskGiB !== undefined && !isNonnegative(minDiskGiB)) ||
    (minInodesPct !== undefined && !isNonnegative(minInodesPct, 100))
  )
    throw new TypeError("Invalid workspace pressure thresholds");
  return async () => {
    if (minDiskGiB === undefined && minInodesPct === undefined) return false;
    const { freeDiskGiB, freeInodesPct } = await measure();
    if (!isNonnegative(freeDiskGiB) || !isNonnegative(freeInodesPct, 100))
      throw new TypeError("Invalid workspace pressure measurements");
    return (
      (minDiskGiB !== undefined && freeDiskGiB < minDiskGiB) ||
      (minInodesPct !== undefined && freeInodesPct < minInodesPct)
    );
  };
}

/** Node-internal only. Cache, orphan and lease-row collection are separate policies. */
export async function collectUnderPressure(
  options: CollectUnderPressureOptions,
): Promise<GcResponse> {
  validateRetention(options.policy);
  return await collect(
    {
      ...options,
      store: options.store.workspaceGc,
      reuse: options.store.workspaceReuse({ retainS: options.policy.minRetainS }),
      scope: { client: null, retainS: options.policy.minRetainS },
      reclaimProofs: options.reclaimProofs === true,
    },
    pressureCheck(options),
  );
}
