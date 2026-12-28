import type { Resources } from "@cell/contract";

import { isMoveUnsettled, type UnusedWorkspace, WorkspaceAdoptionPreChange } from "@cell/executor";
import { dirname } from "node:path";

import type { StorageProber } from "./storage-limit.js";
import type { WorkspaceRemoval } from "./workspace-removal.js";

import { leaseDiskBudget, slotQuotaMatchesBudget } from "./disk-quota.js";
import { safeLeaseName } from "./validation.js";
import { inSlotRecord, type WorkspaceSlots } from "./workspace-slots.js";

/**
 * Adopts the donor's tree for the new lease: in place under a slot layout, by transferring
 * the donor's binding, and by renaming the tree on a plain backend. A slot-layout refusal
 * that is not an unsettled move is a pre-change refusal: the transfer is a single atomic
 * write that either commits or changes nothing, so the caller can release the donor untainted
 * and provision fresh.
 */
export async function adoptWorkspaceTree(
  slots: WorkspaceSlots | undefined,
  workspaceRemoval: WorkspaceRemoval,
  storageProber: StorageProber,
  stagingTimeoutMs: number,
  donorId: string,
  newLeaseId: string,
  limits: Resources | undefined,
): Promise<string> {
  safeLeaseName(donorId);
  safeLeaseName(newLeaseId);
  if (slots === undefined) return await workspaceRemoval.adopt(donorId, newLeaseId);
  try {
    return await adoptIntoSlot(
      slots,
      storageProber,
      workspaceRemoval,
      stagingTimeoutMs,
      donorId,
      newLeaseId,
      limits,
    );
  } catch (error) {
    if (isMoveUnsettled(error)) throw error;
    // A slot-layout adoption is a binding transfer: no rename exists, and the transfer is a
    // single atomic write that either commits or changes nothing. Any refusal therefore
    // proves the bindings record, the trees, and the donor's slot are exactly as this call
    // found them, and the caller can release the donor untainted and provision fresh.
    throw new WorkspaceAdoptionPreChange(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

/**
 * In-place adoption under a slot layout: the adopter takes over the donor's slot binding, so
 * the tree never moves and never renames across a project-quota boundary the kernel would
 * refuse. The requested slot only names the admitted pool entry; placement follows the
 * donor's slot, because the tree cannot move to another one.
 */
async function adoptIntoSlot(
  slots: WorkspaceSlots,
  storageProber: StorageProber,
  workspaceRemoval: WorkspaceRemoval,
  stagingTimeoutMs: number,
  donorId: string,
  newLeaseId: string,
  limits: Resources | undefined,
): Promise<string> {
  const binding = await slots.binding(donorId);
  // A donor with no binding has no tree the slot layout can hand over: its workspace is gone
  // or never existed, and adopting a path no binding proves would be a guess.
  if (binding === undefined) throw new Error("donor lease has no workspace slot binding");
  // A donor with a tree parked under quarantine still charges its slot's project for that
  // tree; adopting its binding would hand the adopter a slot whose usage it cannot see.
  if (await workspaceRemoval.hasQuarantinedTree(donorId))
    throw new Error("donor lease has a quarantined tree");
  // The tree stays charged to the donor's slot, so that slot's quota must match the adopter's
  // budget before anything changes; a mismatch refuses before the bindings write.
  const budget = limits === undefined ? undefined : leaseDiskBudget(limits);
  if (budget !== undefined) {
    const entry = slots.entries().find((spec) => spec.name === binding.slot);
    const quota =
      entry?.project === undefined
        ? undefined
        : await storageProber.slotQuota(entry.directory, entry.project);
    if (!slotQuotaMatchesBudget(quota, budget))
      throw new Error("workspace slot quota does not match the lease disk budget");
  }
  const adopted = await slots.transfer(donorId, newLeaseId);
  // The donor's stage residue and publish marker are swept by the donor key after the transfer,
  // under the slot the transfer just named: the residue still charges the slot's project until
  // the sweep, and a failed sweep leaves only donor-key residue, which the slot's next fresh
  // binding clears with the staging directory. Sweeping only after a committed transfer keeps
  // every refusal above a true pre-change refusal: nothing donor-side has been touched.
  await workspaceRemoval
    .sweepStageIn(dirname(adopted.workspace), donorId, stagingTimeoutMs)
    .catch(() => undefined);
  return adopted.workspace;
}

/**
 * Ends a slot binding's hold when the lease's tree is proven absent and nothing is parked
 * under quarantine for it without a hold recorded. Any doubt — an unreadable tree, a parked
 * quarantine with no hold on the lease's account, no binding — keeps the binding: freeing a
 * slot the project still charges would let the next lease land on usage it cannot see. A
 * recorded hold fences the quarantined slot on its own, so a workspace the lease re-bound
 * elsewhere is reclaimed with its tree instead of stranding a second slot per stuck
 * quarantine; the crash window between the quarantine rename and the hold write — quarantined
 * and no hold recorded — stays protected.
 */
export async function reclaimStaleSlotBinding(
  slots: WorkspaceSlots | undefined,
  workspaceRemoval: WorkspaceRemoval,
  leaseId: string,
): Promise<void> {
  if (slots === undefined) return;
  if ((await slots.binding(leaseId)) === undefined) return;
  if ((await workspaceRemoval.measure(leaseId)) !== undefined) return;
  if (
    (await workspaceRemoval.hasQuarantinedTree(leaseId)) &&
    (await slots.heldSlot(leaseId)) === undefined
  )
    return;
  await slots.forget(leaseId);
}

/**
 * Frees the slot of an ended lease that never came to own its workspace. `inUse` tells whether a
 * unit of the lease exists; when it rejects, the slot is kept. It is asked only for a lease that
 * has a binding, so at most once for each slot. Without a slot pool nothing is reserved apart from the
 * workspace directory; a slot that a pool configured earlier still records for the lease is left alone.
 */
export async function reclaimUnusedSlot(
  slots: WorkspaceSlots | undefined,
  workspaceRoot: string,
  leaseId: string,
  inUse: () => Promise<boolean>,
): Promise<UnusedWorkspace> {
  safeLeaseName(leaseId);
  if (slots === undefined)
    return (await inSlotRecord(workspaceRoot, leaseId)) ? "unproven" : "nothing-reserved";
  const bound = (await slots.binding(leaseId)) !== undefined;
  if (bound && (await inUse())) throw new Error("a unit may still use the workspace slot");
  await slots.releaseUnused(leaseId);
  return bound ? "freed" : "nothing-reserved";
}

/**
 * Proves every lease-keyed artifact is gone without touching a tree. The final reads are the
 * positive confirmation: a tree still present under its binding, an unreadable measurement,
 * or a quarantine hold all leave the proof unwritten for a later retention pass.
 */
export async function proveWorkspaceReclaim(
  slots: WorkspaceSlots | undefined,
  workspaceRemoval: WorkspaceRemoval,
  stagingTimeoutMs: number,
  leaseId: string,
): Promise<void> {
  await workspaceRemoval.sweepEveryStage(leaseId, stagingTimeoutMs);
  if (slots === undefined) return;
  if (
    (await slots.heldSlot(leaseId)) !== undefined &&
    !(await workspaceRemoval.hasQuarantinedTree(leaseId))
  )
    await slots.releaseHold(leaseId);
  await reclaimStaleSlotBinding(slots, workspaceRemoval, leaseId);
  if ((await slots.heldSlot(leaseId)) !== undefined || (await slots.binding(leaseId)) !== undefined)
    throw new Error("workspace reclaim proof is incomplete");
}

/**
 * Forgets a removed lease's binding. A lease with a tree parked under quarantine and no hold
 * recorded for it — the crash window between the quarantine rename and the hold write — keeps
 * its binding: the slot's project still charges the parked tree. Once the hold is recorded the
 * hold, not the binding, fences the slot, and a workspace the lease re-bound elsewhere is
 * forgotten with its tree; the purge's own removal ends the hold.
 */
export async function forgetUnlessQuarantined(
  slots: WorkspaceSlots | undefined,
  workspaceRemoval: WorkspaceRemoval,
  leaseId: string,
): Promise<void> {
  if (slots === undefined) return;
  if (
    (await workspaceRemoval.hasQuarantinedTree(leaseId)) &&
    (await slots.heldSlot(leaseId)) === undefined
  )
    return;
  await slots.forget(leaseId);
}

/**
 * Removes a proven-quarantined tree and ends the slot hold the quarantine record kept. A crash
 * between the proven removal and the hold release leaves the hold in place; the retry ends it.
 * A lease that re-bound to another slot after its quarantine may still carry a binding whose
 * tree is gone; the reclaim ends that one too, and only with its tree proven absent and nothing
 * parked under quarantine for it without a hold recorded.
 */
export async function removeQuarantinedTreeAction(
  slots: WorkspaceSlots | undefined,
  workspaceRemoval: WorkspaceRemoval,
  stagingTimeoutMs: number,
  leaseId: string,
): Promise<void> {
  if (slots === undefined) {
    // The flat layout keeps no hold record: the removal alone proves the tree gone.
    await workspaceRemoval.removeQuarantined(leaseId, stagingTimeoutMs);
    return;
  }
  const heldSlot = await slots.heldSlot(leaseId);
  await workspaceRemoval.removeQuarantined(leaseId, stagingTimeoutMs);
  // The proven removal ends only the hold this lease owns; a hold another lease owns — or a
  // hold this lease does not — stays until its own proven removal.
  if (heldSlot !== undefined) await slots.releaseHold(leaseId);
  await reclaimStaleSlotBinding(slots, workspaceRemoval, leaseId);
}
