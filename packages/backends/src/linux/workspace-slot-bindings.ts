import { basename, dirname, join } from "node:path";

import type { WorkspaceTreePosition } from "./workspace-removal.js";
import type { WorkspaceSlotBinding, WorkspaceSlots } from "./workspace-slots.js";

import { makeWorkspaceDirectory, realPath } from "./validation.js";

interface SlotBindingResult {
  readonly binding: WorkspaceSlotBinding;
  readonly created: boolean;
}

/**
 * Binds a lease to its slot, matching an explicitly requested slot against the pool. `create`
 * also materializes the slot's workspace directory and, if that fails on a binding this call
 * created, releases it again: a persisted binding with no owned GC row to remove it would hold
 * the slot forever, and the slot would never be reused. A binding that already existed is never
 * forgotten, because dropping it would strand the live workspace tree; when `create` finds a
 * pre-existing binding whose directory is missing — provisioning never finished — it creates
 * that directory exclusively, so the returned path is one this call or a proven earlier call
 * created. An existing directory still fails, per the create contract. The admitted slot may be
 * held by another lease, held under a quarantine, or carry a crashed lease's residue, so — like
 * a fresh createWorkspace — a `create: false` bind falls back to any free slot. A lease whose
 * quarantine moved its binding into a hold has no binding here: the hold is a separate record,
 * so a fresh createWorkspace binds a different free slot instead of reusing the held one.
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
    if (create) await makeSlotWorkspace(slots, leaseId, existing, false);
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
 * The parent directory the lease's staging marker is checked against: the workspace root in
 * the flat layout, the lease's bound slot in a slot layout. A lease with no tree has no
 * staging area, so this yields undefined instead of throwing.
 */
export async function workspaceTreeParent(
  slots: WorkspaceSlots | undefined,
  workspaceRoot: string,
  leaseId: string,
): Promise<string | undefined> {
  return (await slotTreePosition(slots, workspaceRoot, leaseId))?.parent;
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
