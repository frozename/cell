import { isMoveUnsettled } from "@cell/executor";
import { basename, dirname, join } from "node:path";

import type { SlotProjectQuota, StorageProber } from "./storage-limit.js";
import type { LinuxBackendOptions } from "./types.js";
import type { RemovalResult } from "./workspace-discard.js";
import type {
  WorkspaceRemoval,
  WorkspaceRemovalLayout,
  WorkspaceTreePosition,
} from "./workspace-removal.js";

import { confinedWorkspace, makeWorkspaceDirectory, realPath } from "./validation.js";
import { type WorkspaceSlotBinding, WorkspaceSlots } from "./workspace-slots.js";

/** The configured slot pool, or undefined for the plain layout. */
export function configuredSlots(
  workspaceRoot: string,
  config: LinuxBackendOptions["workspaceSlots"],
  removal: WorkspaceRemoval,
  stageTimeoutMs: number,
): WorkspaceSlots | undefined {
  if (config === undefined) return undefined;
  return new WorkspaceSlots(workspaceRoot, config, {
    quarantined: (leaseId): Promise<boolean> => removal.hasQuarantinedTree(leaseId),
    clearStage: (slot, leaseId): Promise<void> => removal.clearStage(slot, leaseId, stageTimeoutMs),
  });
}

/**
 * Settles the binding a failed direct creation made, once its workspace was discarded. A removal
 * that failed leaves the tree there and the binding stays with it: a direct createUnit lease has no
 * GC row that would ever retry the removal, so the binding holds the slot — free() and
 * workspaceExists refuse it — until an operator clears it by hand.
 */
export async function settleDiscardedSlot(
  slots: WorkspaceSlots,
  leaseId: string,
  slot: string,
  discarded: RemovalResult,
): Promise<void> {
  if (discarded.removed) await slots.forget(leaseId).catch(() => undefined);
  else if (isMoveUnsettled(discarded.error)) slots.takeOutOfUse(slot, discarded.error);
}

/** The project quota provisioning assigned to the lease's slot; undefined when nothing names it. */
export async function leaseSlotQuota(
  slots: WorkspaceSlots | undefined,
  prober: StorageProber,
  leaseId: string,
): Promise<SlotProjectQuota | undefined> {
  const binding = await slots?.binding(leaseId);
  const entry = slots?.entries().find((slot) => slot.name === binding?.slot);
  if (entry?.project === undefined) return undefined;
  return await prober.slotQuota(entry.directory, entry.project);
}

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
    unsettled: (slot, error): void => {
      slots()?.takeOutOfUse(slot, error);
    },
  };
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
    slot: binding.slot,
  };
}

/**
 * Accepts only the workspace directory the lease was bound to. A slot layout puts it one
 * directory deeper than the legacy `<workspaceRoot>/<leaseId>` shape.
 */
export async function confineLeaseWorkspace(
  slots: WorkspaceSlots | undefined,
  workspaceRoot: string,
  configured: string,
  leaseId: string,
): Promise<string> {
  const workspace = await confinedWorkspace(
    configured,
    workspaceRoot,
    leaseId,
    slots !== undefined,
  );
  if (slots !== undefined && !(await slots.matches(leaseId, workspace)))
    throw new Error("lease workspace root does not match the lease slot binding");
  return workspace;
}
