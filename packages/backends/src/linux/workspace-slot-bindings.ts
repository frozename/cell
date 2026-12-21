import { basename, dirname, join } from "node:path";

import type { WorkspaceRemovalLayout, WorkspaceTreePosition } from "./workspace-removal.js";
import type { WorkspaceSlotBinding, WorkspaceSlots } from "./workspace-slots.js";

import { makeWorkspaceDirectory, realPath } from "./validation.js";

interface SlotBindingResult {
  readonly binding: WorkspaceSlotBinding;
  readonly created: boolean;
}

/**
 * Binds a lease to its slot, matching an explicitly requested slot against the pool, and
 * materializes the slot's workspace directory. If that mkdir fails on a binding this call
 * created, the binding is released again: a persisted binding with no owned GC row to remove
 * it would hold the slot forever, and the slot would never be reused. A binding that already
 * existed is never forgotten, because dropping it would strand the live workspace tree; when
 * a pre-existing binding's directory is missing — provisioning never finished — it is created
 * exclusively, so the returned path is one this call or a proven earlier call created. An
 * existing directory still fails, per the create contract. The admitted slot may be held by
 * another lease, held under a quarantine, or carry a crashed lease's residue: the bind refuses
 * it, and the caller's fresh retry binds any free slot instead. A lease whose quarantine moved
 * its binding into a hold has no binding here: the hold is a separate record, so a fresh
 * createWorkspace binds a different free slot instead of reusing the held one.
 *
 * An explicitly requested slot goes through the allocation under the slots lock, so a lease
 * whose binding still stands while its tree is parked under quarantine — the window a failed
 * hold write leaves — has that binding converted into the hold instead of completing it: the
 * call refuses the slot, and the caller's fresh retry lands elsewhere.
 */
export async function bindLeaseSlot(
  slots: WorkspaceSlots,
  leaseId: string,
  slot: string | undefined,
): Promise<SlotBindingResult> {
  if (slot === undefined) return await allocateSlot(slots, leaseId, undefined);
  const result = await slots.allocate(leaseId, slot);
  if (result.binding.slot !== slot) throw new Error("lease is bound to another workspace slot");
  await makeSlotWorkspace(slots, leaseId, result.binding, result.created);
  return result;
}

async function allocateSlot(
  slots: WorkspaceSlots,
  leaseId: string,
  slot: string | undefined,
): Promise<SlotBindingResult> {
  const result = await slots.allocate(leaseId, slot);
  await makeSlotWorkspace(slots, leaseId, result.binding, result.created);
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

/** The workspace layout, resolved lazily while the slot pool initializes. */
export function workspaceRemovalLayout(
  slots: () => WorkspaceSlots | undefined,
  workspaceRoot: string,
): WorkspaceRemovalLayout {
  return {
    position: (leaseId): Promise<WorkspaceTreePosition | undefined> =>
      slotTreePosition(slots(), workspaceRoot, leaseId),
    stageParents: (): readonly string[] | undefined => {
      const pool = slots();
      if (pool === undefined) return undefined;
      return pool.entries().map((entry) => entry.directory);
    },
  };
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
