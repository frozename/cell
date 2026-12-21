import type { GcResponse } from "@cell/contract";
import type { WorkspaceTreeUsage } from "@cell/executor";

import type { InterruptedAdoption, StaleClaim } from "./workspace-gc-store.js";

import {
  canAdd,
  type Collection,
  credit,
  type GcBackend,
  measureClaim,
} from "./workspace-gc-shared.js";

type Located = "present" | "absent" | "unknown";

async function locate(
  input: Collection,
  id: string,
  measure: ((id: string) => Promise<WorkspaceTreeUsage | undefined>) | undefined,
): Promise<Located> {
  if (measure === undefined) return "unknown";
  const measured = await measureClaim(
    () => measure(id),
    () => input.onDiagnostic?.({ kind: "measurement-failed", leaseId: id }),
  );
  if (measured === undefined) return "unknown";
  return measured.usage === undefined ? "absent" : "present";
}

/**
 * A donor whose tree was renamed away never reaches its own removal, so its
 * stage residue and publish marker are swept by its own key before its claim
 * turns terminal. The adopter's key is never passed here.
 */
async function sweepDonors(
  input: Collection,
  backend: GcBackend | undefined,
  donors: readonly string[],
): Promise<boolean> {
  for (const donor of donors) {
    try {
      await backend?.sweepWorkspaceStage?.(donor);
    } catch {
      input.onDiagnostic?.({ kind: "removal-failed", leaseId: donor });
      return false;
    }
  }
  return true;
}

// Same receipt machine as retained rows: measure, persist the measurement,
// remove, then credit exactly once. Any failure leaves the receipt claimable.
async function collectOrphan(
  input: Collection,
  { id, receipt, lease, donors }: InterruptedAdoption,
  total: GcResponse,
): Promise<WorkspaceTreeUsage | undefined> {
  const backend = input.resolveBackend(lease);
  if (backend?.measureWorkspaceTree === undefined || backend.removeWorkspaceTree === undefined)
    return undefined;
  const measurement =
    receipt.state === "claimed"
      ? await measureClaim(
          () => backend.measureWorkspaceTree?.(id) ?? Promise.resolve(undefined),
          () => input.onDiagnostic?.({ kind: "measurement-failed", leaseId: id }),
        )
      : undefined;
  if (input.signal.aborted) return undefined;
  const usage = input.store.prepareOrphanRemoval(id, input.scope, measurement);
  if (usage === undefined || !canAdd(total, usage)) return undefined;
  // The rename landed: the donors' own trees are gone, their stage keys are not.
  if (!(await sweepDonors(input, backend, donors))) return undefined;
  try {
    await backend.removeWorkspaceTree(id);
  } catch {
    input.onDiagnostic?.({ kind: "removal-failed", leaseId: id });
    return undefined;
  }
  return input.store.finishOrphanRemoval(id, input.reclaimProofs);
}

/** One visit per orphan per pass: the cursor skips a failure and reaches the rest. */
export async function collectOrphans(input: Collection, total: GcResponse): Promise<GcResponse> {
  let sum = total;
  let after: InterruptedAdoption | undefined;
  while (!input.signal.aborted) {
    const orphan = input.store.claimInterruptedAdoption(input.scope, after);
    if (orphan === undefined) break;
    after = orphan;
    const usage = await collectOrphan(input, orphan, sum);
    if (usage !== undefined) sum = credit(sum, usage);
  }
  return sum;
}

// Hand the donor's tree to the pass that owns its location. Every outcome is a
// conditional row update, so concurrent passes agree without crediting anything.
async function settleClaim(input: Collection, claim: StaleClaim): Promise<void> {
  const backend = input.resolveBackend(claim.lease);
  const root = await locate(input, claim.id, backend?.measureWorkspaceTree?.bind(backend));
  if (root === "present") {
    // An absent, unowned target and an intact donor mean the claim never
    // transferred the tree. Keep any recorded suspicion; other stale claims
    // are still released conservatively for ordinary GC only.
    input.reuse.releaseClaim(claim.id, claim.target, { tainted: claim.taintOnRelease });
    return;
  }
  if (root === "unknown") return;
  const quarantine = await locate(input, claim.id, backend?.measureQuarantinedTree?.bind(backend));
  if (quarantine === "present") input.reuse.markQuarantined(claim.id, claim.target);
  else if (quarantine === "absent" && (await sweepDonors(input, backend, [claim.id])))
    input.store.markClaimAbsent(claim.id, claim.target, input.reclaimProofs);
}

/**
 * Donor claims left behind by a throw or crash after claimForReuse, or by a
 * completed adoption whose adopter has since ended. The adopter's own tree is
 * never touched here; it belongs to ordinary, quarantine or orphan GC.
 */
export async function collectStaleClaims(
  input: Collection,
  total: GcResponse,
): Promise<GcResponse> {
  let after: StaleClaim | undefined;
  while (!input.signal.aborted) {
    const claim = input.store.nextStaleClaim(input.scope, after);
    if (claim === undefined) break;
    after = claim;
    await settleClaim(input, claim);
  }
  return total;
}
