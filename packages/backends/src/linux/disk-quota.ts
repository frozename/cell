import type { Resources } from "@cell/contract";
import type {
  ArchiveEntry,
  InspectedEntry,
  IsolationUnit,
  WorkspaceStorageBudget,
  WorkspaceTreeUsage,
} from "@cell/executor";

import type { RemainingStorage } from "./workspace-protocol.js";

type WorkspaceApplier = NonNullable<IsolationUnit["workspaceApplier"]>;
type ManifestEntryHint = Parameters<NonNullable<WorkspaceApplier["inspect"]>>[1];
type InspectedEntries = readonly InspectedEntry[];

const unlimited = Number.MAX_SAFE_INTEGER;

/** The byte count of a per-lease disk budget, rounded to whole bytes and required to be exactly representable. */
export function diskGiBToBytes(diskGiB: number): number {
  const bytes = Math.round(diskGiB * 1024 ** 3);
  if (!Number.isSafeInteger(bytes) || bytes <= 0)
    throw new Error("diskGiB limit is outside the supported range");
  return bytes;
}

/**
 * The largest page size any supported Linux host uses. tmpfs byte sizes are aligned to this
 * multiple before they reach the runner: the kernel rounds size= up to whole pages and df and
 * statfs report the rounded-up value, and every supported page size divides this constant
 * exactly, so an aligned request is reported back unchanged.
 */
export const TMPFS_PAGE_ALIGN_BYTES = 65_536;

/** Rounds a byte count up to a multiple of the alignment. */
export function pageAlignBytes(bytes: number, alignment: number): number {
  return Math.ceil(bytes / alignment) * alignment;
}

/**
 * Splits a disk budget across the sandbox's two tmpfs mounts: /tmp takes the floor of the budget
 * and /home/sandbox the remainder. With a page alignment each half is rounded up to a whole page
 * multiple, because the kernel rounds size= up anyway; the two sizes together can then exceed the
 * budget by less than two pages.
 */
export function tmpfsMountSizes(
  bytes: number,
  alignment = 1,
): { readonly tmp: number; readonly home: number } {
  const tmp = pageAlignBytes(Math.floor(bytes / 2), alignment);
  return { tmp, home: pageAlignBytes(bytes - Math.floor(bytes / 2), alignment) };
}

/** The optional per-lease disk budget derived from class limits; undefined when neither field is set. */
export interface LeaseDiskBudget {
  readonly bytes?: number;
  readonly inodes?: number;
}

export function leaseDiskBudget(limits: Resources): LeaseDiskBudget | undefined {
  const bytes = limits.diskGiB === undefined ? undefined : diskGiBToBytes(limits.diskGiB);
  const inodes = limits.inodes;
  if (bytes === undefined && inodes === undefined) return undefined;
  return { ...(bytes === undefined ? {} : { bytes }), ...(inodes === undefined ? {} : { inodes }) };
}

/**
 * Composes the node-provided storage budget with the per-lease disk budget. The returned
 * `remaining` keeps the stricter of the two counters on each axis against the last refreshed
 * workspace usage; `refresh` measures the workspace again before the next batch is admitted.
 */
export function composeRemainingStorage(
  budget: LeaseDiskBudget,
  node: RemainingStorage | undefined,
  usage: () => Promise<WorkspaceTreeUsage | undefined>,
): { remaining: RemainingStorage; refresh: () => Promise<void> } {
  let used: WorkspaceTreeUsage = { bytes: 0, inodes: 0 };
  const remaining = (): WorkspaceStorageBudget => {
    const observed = node?.() ?? { bytes: unlimited, entries: unlimited };
    return {
      bytes:
        budget.bytes === undefined
          ? observed.bytes
          : Math.min(observed.bytes, Math.max(0, budget.bytes - used.bytes)),
      entries:
        budget.inodes === undefined
          ? observed.entries
          : Math.min(observed.entries, Math.max(0, budget.inodes - used.inodes)),
    };
  };
  const refresh = async (): Promise<void> => {
    used = (await usage()) ?? { bytes: 0, inodes: 0 };
  };
  return { remaining, refresh };
}

/** Refreshes the measured workspace usage before every mutating applier operation. */
export function withDiskBudgetRefresh(
  applier: WorkspaceApplier,
  refresh: () => Promise<void>,
): WorkspaceApplier {
  // Each optional operation is forwarded by calling through the wrapped applier, so no method
  // value is ever detached from the object that owns it.
  const wrapped: WorkspaceApplier = {
    removeEntries: async (paths: readonly string[], signal?: AbortSignal): Promise<void> => {
      await refresh();
      await applier.removeEntries(paths, signal);
    },
    installEntries: async (
      entries: readonly ArchiveEntry[],
      signal?: AbortSignal,
    ): Promise<void> => {
      await refresh();
      await applier.installEntries(entries, signal);
    },
  };
  if (applier.inspect !== undefined) {
    wrapped.inspect = async (
      signal: AbortSignal,
      wanted?: ManifestEntryHint,
    ): Promise<InspectedEntries> => {
      const entries = await applier.inspect?.(signal, wanted);
      if (entries === undefined) throw new Error("workspace applier lost its inspector");
      return entries;
    };
  }
  if (applier.applyBatch !== undefined) {
    wrapped.applyBatch = async (
      remove: readonly string[],
      entries: readonly ArchiveEntry[],
      signal: AbortSignal,
      prepare: Parameters<NonNullable<WorkspaceApplier["applyBatch"]>>[3],
    ): Promise<void> => {
      await refresh();
      await applier.applyBatch?.(remove, entries, signal, prepare);
    };
  }
  return wrapped;
}

/** True when a measured workspace usage passed the lease's disk or inode budget. */
export function exceedsDiskBudget(
  budget: LeaseDiskBudget,
  usage: WorkspaceTreeUsage | undefined,
): boolean {
  if (usage === undefined) return false;
  return (
    (budget.bytes !== undefined && usage.bytes > budget.bytes) ||
    (budget.inodes !== undefined && usage.inodes > budget.inodes)
  );
}
