import type { GcResponse } from "@cell/contract";
import type { WorkspaceTreeUsage } from "@cell/executor";

import type { QuarantineCandidate } from "./workspace-gc-store.js";

import {
  canAdd,
  type Collection,
  credit,
  type GcBackend,
  isEmptyUsage,
  measureClaim,
} from "./workspace-gc-shared.js";

/** Removal retries for one quarantined tree within a single collection pass; later passes back off. */
const QUARANTINE_PURGE_ATTEMPTS = 3;
/** Parked (stuck) rows retried per pass, so a pile of them cannot stall collection. */
export const STUCK_RETRIES_PER_PASS = 4;
/** Parked rows surfaced as diagnostics per pass. */
const PARKED_REPORT_LIMIT = 32;

type QuarantineBackend = Required<
  Pick<
    GcBackend,
    | "measureWorkspaceTree"
    | "removeWorkspaceTree"
    | "measureQuarantinedTree"
    | "removeQuarantinedTree"
  >
>;
/** What one pass did: credited trees, a failure to count against the backoff, or a skip. */
type Step = {
  readonly outcome: "done" | "skipped" | "failed";
  readonly credited?: WorkspaceTreeUsage;
};

function complete(backend: GcBackend | undefined): backend is QuarantineBackend {
  return (
    backend?.measureWorkspaceTree !== undefined &&
    backend.removeWorkspaceTree !== undefined &&
    backend.measureQuarantinedTree !== undefined &&
    backend.removeQuarantinedTree !== undefined
  );
}

function add(total: GcResponse, usage: WorkspaceTreeUsage | undefined): GcResponse {
  return usage === undefined || isEmptyUsage(usage) ? total : credit(total, usage);
}

// The lease name may still hold a tree: the fresh tree of a lease that fenced
// out of adoption, or a suspect tree whose quarantine rename never landed. The
// row is ended, so nothing mounts it. Its measurement is durable and credited
// only on the removing -> reaped transition, so concurrent passes (two client
// gc verbs, or a client gc and pressure GC) credit it once.
async function reapRemainder(
  input: Collection,
  backend: QuarantineBackend,
  id: string,
  total: GcResponse,
): Promise<Step> {
  const { store, scope, signal, onDiagnostic } = input;
  let receipt = store.remainder(id);
  if (receipt.state === "none" || receipt.state === "absent") {
    const measured = await measureClaim(
      () => backend.measureWorkspaceTree(id),
      () => onDiagnostic?.({ kind: "measurement-failed", leaseId: id }),
    );
    if (measured === undefined) return { outcome: "failed" };
    if (signal.aborted) return { outcome: "skipped" };
    // An ineligible row (another pass made it terminal, or it was moved) is skipped.
    receipt = store.prepareRemainder(id, scope, measured.usage) ?? receipt;
  }
  if (receipt.state === "reaped") return { outcome: "done" };
  if (receipt.state !== "removing") return { outcome: "skipped" };
  if (!canAdd(total, receipt.usage)) return { outcome: "skipped" };
  try {
    await backend.removeWorkspaceTree(id);
  } catch {
    onDiagnostic?.({ kind: "removal-failed", leaseId: id });
    return { outcome: "failed" };
  }
  const credited = store.finishRemainder(id);
  return credited === undefined ? { outcome: "done" } : { outcome: "done", credited };
}

/** Bounded retries within one pass, abandoned as soon as the caller aborts. */
async function purge(
  remove: (id: string) => Promise<void>,
  id: string,
  signal: AbortSignal,
): Promise<boolean | "aborted"> {
  for (let tried = 0; tried < QUARANTINE_PURGE_ATTEMPTS; tried++) {
    if (signal.aborted) return "aborted";
    try {
      await remove(id);
      return true;
    } catch {
      // The pre-removal receipt survives for a later pass.
    }
  }
  return false;
}

async function purgeQuarantined(
  input: Collection,
  backend: QuarantineBackend,
  { id, receipt }: QuarantineCandidate,
  total: GcResponse,
): Promise<Step> {
  const { store, scope, signal, onDiagnostic, onEvent } = input;
  const measurement =
    receipt.state === "claimed"
      ? await measureClaim(
          () => backend.measureQuarantinedTree(id),
          () => onDiagnostic?.({ kind: "measurement-failed", leaseId: id }),
        )
      : undefined;
  // An unmeasurable tree is not evidence of absence, but it is a failed pass.
  if (receipt.state === "claimed" && measurement === undefined) return { outcome: "failed" };
  if (signal.aborted) return { outcome: "skipped" };
  const usage = store.prepareQuarantineRemoval(id, scope, measurement);
  if (usage === undefined || !canAdd(total, usage)) return { outcome: "skipped" };
  const purged = await purge(backend.removeQuarantinedTree.bind(backend), id, signal);
  if (purged === "aborted") return { outcome: "skipped" };
  if (!purged) return { outcome: "failed" };
  const reaped = store.finishRemoval(id);
  if (reaped === undefined) return { outcome: "done" };
  onEvent?.(reaped.event);
  if (isEmptyUsage(reaped.usage)) return { outcome: "done" };
  return { outcome: "done", credited: reaped.usage };
}

/**
 * Each tree (the lease-name remainder and the quarantined tree) has its own
 * durable receipt and is credited once. Any failure, measurement included,
 * counts against the persisted backoff; the quarantine receipt never turns
 * terminal before the remainder is gone.
 */
async function attemptQuarantine(
  input: Collection,
  candidate: QuarantineCandidate,
  total: GcResponse,
  reported: Set<string>,
): Promise<GcResponse> {
  const backend = input.resolveBackend(candidate.lease);
  if (!complete(backend)) return total;
  const { id } = candidate;
  const remainder = await reapRemainder(input, backend, id, total);
  let sum = add(total, remainder.credited);
  let step: Step = remainder;
  if (remainder.outcome === "done" && !input.signal.aborted) {
    step = await purgeQuarantined(input, backend, candidate, sum);
    sum = add(sum, step.credited);
  }
  if (step.outcome === "failed") {
    const outcome = input.store.recordPurgeFailure(id);
    if (outcome === "stuck") reported.add(id);
    input.onDiagnostic?.({
      kind: outcome === "stuck" ? "quarantine-purge-stuck" : "quarantine-purge-failed",
      leaseId: id,
    });
  }
  return sum;
}

export async function collectQuarantined(
  input: Collection,
  total: GcResponse,
): Promise<GcResponse> {
  let sum = total;
  let after: QuarantineCandidate | undefined;
  let stuckRetries = 0;
  const reported = new Set<string>();
  while (!input.signal.aborted) {
    const candidate = input.store.claimQuarantined(input.scope, after);
    if (candidate === undefined) break;
    after = candidate;
    if (candidate.stuck && ++stuckRetries > STUCK_RETRIES_PER_PASS) continue;
    sum = await attemptQuarantine(input, candidate, sum, reported);
  }
  // Parked rows are never silent: every pass surfaces them until they are reaped.
  for (const leaseId of input.store.parkedQuarantined(input.scope, PARKED_REPORT_LIMIT)) {
    if (!reported.has(leaseId)) input.onDiagnostic?.({ kind: "quarantine-purge-stuck", leaseId });
  }
  return sum;
}
