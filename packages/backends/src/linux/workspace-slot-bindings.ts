import { basename, dirname, join } from "node:path";

import type { WorkspaceTreePosition } from "./workspace-removal.js";
import type { WorkspaceSlotBinding, WorkspaceSlots } from "./workspace-slots.js";

import { makeWorkspaceDirectory, realPath } from "./validation.js";

export interface SlotBindingResult {
  readonly binding: WorkspaceSlotBinding;
  readonly created: boolean;
}

/**
 * Binds a lease to its slot, matching an explicitly requested slot against the pool. `create`
 * also materializes the slot's workspace directory and, if that fails on a binding this call
 * created, releases it again: a persisted binding with no owned GC row to remove it would hold
 * the slot forever, and the slot would never be reused. A binding that already existed — the
 * node's free-slot fallback retries a bound lease without a slot name — is never forgotten,
 * because dropping it would strand the live workspace tree. An adoption passes `create: false`:
 * it renames the donor's tree into the directory exclusively, and a directory the backend
 * created would make that rename refuse. The admitted slot may be held by another lease or
 * carry a crashed lease's residue, so — like a fresh createWorkspace — the adoption falls back
 * to any free slot.
 */
export async function bindLeaseSlot(
  slots: WorkspaceSlots,
  leaseId: string,
  slot: string | undefined,
  create: boolean,
): Promise<SlotBindingResult> {
  if (slot === undefined) return await allocateSlot(slots, leaseId, undefined, create);
  const existing = await slots.binding(leaseId);
  if (existing !== undefined) {
    if (existing.slot !== slot) throw new Error("lease is bound to another workspace slot");
    return { binding: existing, created: false };
  }
  if (!slots.owns(slot)) throw new Error("workspace slot is not in the configured pool");
  if (!create) {
    try {
      return await slots.allocate(leaseId, slot);
    } catch {
      // The admitted slot is held, unprovisioned, or carries residue: try any free slot.
      return await allocateSlot(slots, leaseId, undefined, false);
    }
  }
  return await allocateSlot(slots, leaseId, slot, create);
}

async function allocateSlot(
  slots: WorkspaceSlots,
  leaseId: string,
  slot: string | undefined,
  create: boolean,
): Promise<SlotBindingResult> {
  const result = await slots.allocate(leaseId, slot);
  if (create) await makeSlotWorkspace(slots, leaseId, result.binding, result.created);
  return result;
}

async function makeSlotWorkspace(
  slots: WorkspaceSlots,
  leaseId: string,
  bound: WorkspaceSlotBinding,
  created: boolean,
): Promise<void> {
  try {
    await makeWorkspaceDirectory(bound.workspace);
  } catch (error) {
    if (created) await slots.forget(leaseId).catch(() => undefined);
    throw error;
  }
}

/** The lease's slot workspace, resolved from the persisted binding. */
export async function slotWorkspacePath(
  slots: WorkspaceSlots | undefined,
  workspaceRoot: string,
  leaseId: string,
): Promise<string> {
  if (slots === undefined) return join(await realPath(workspaceRoot), leaseId);
  const binding = await slots.binding(leaseId);
  if (binding === undefined) throw new Error("lease has no workspace slot binding");
  return await realPath(binding.workspace);
}

/**
 * Where the lease's tree and staging directory sit for measurement and removal. A lease with
 * no binding — it was never bound, or its tree is already removed and the binding forgotten —
 * has no tree, so this yields undefined instead of throwing: GC removal retries after a
 * forget stay idempotent instead of failing forever on a lost binding.
 */
export async function slotTreePosition(
  slots: WorkspaceSlots | undefined,
  workspaceRoot: string,
  leaseId: string,
): Promise<WorkspaceTreePosition | undefined> {
  if (slots === undefined) return { parent: await realPath(workspaceRoot), tree: leaseId };
  const binding = await slots.binding(leaseId);
  if (binding === undefined) return undefined;
  return {
    parent: await realPath(dirname(binding.workspace)),
    tree: basename(binding.workspace),
  };
}
