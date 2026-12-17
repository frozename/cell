import type { Resources } from "@cell/contract";
import type {
  ArchiveEntry,
  InspectedEntry,
  IsolationUnit,
  WorkspaceStorageBudget,
  WorkspaceTreeUsage,
} from "@cell/executor";

import type { SlotProjectQuota } from "./storage-limit.js";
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

/**
 * The largest filesystem block a slot's hard limits may differ from the lease disk budget and
 * still be treated as the same limit: the statfs reader derives limits in whole filesystem
 * blocks, and no supported filesystem uses a block larger than this. A prober that does not
 * report the block size falls back to this ceiling.
 */
const SLOT_QUOTA_BLOCK_TOLERANCE_BYTES = 65_536;

/**
 * True when a slot's project quota hard limits agree with the lease disk budget on every axis
 * the budget sets, within one filesystem block of tolerance. The kernel stops writes at the
 * slot's hard limit, so a lease admitted under a quota that differs from its budget — in either
 * direction — runs against a limit the class did not promise: below the budget the workload is
 * stopped before its budget is reachable, above it the slot lets the workload past what the
 * class allows. The inode axis is compared exactly: statfs reports the project's inode limit
 * without rounding. A hard limit of zero is no limit, not a budget of zero, so it never matches;
 * an unreadable quota never matches either, and the binding is refused instead of silently
 * under- or over-enforced.
 */
export function slotQuotaMatchesBudget(
  quota: SlotProjectQuota | undefined,
  budget: LeaseDiskBudget,
): boolean {
  if (quota === undefined) return false;
  const tolerance = quota.blockBytes ?? SLOT_QUOTA_BLOCK_TOLERANCE_BYTES;
  if (budget.bytes !== undefined) {
    if (quota.hardBytes === undefined || quota.hardBytes <= 0) return false;
    if (Math.abs(quota.hardBytes - budget.bytes) > tolerance) return false;
  }
  if (budget.inodes !== undefined) {
    if (quota.hardInodes === undefined || quota.hardInodes <= 0) return false;
    if (quota.hardInodes !== budget.inodes) return false;
  }
  return true;
}

/**
 * The project inodes a slot's own directories hold outside the workspace tree: the slot
 * directory itself and the staging directory both carry the project ID, and the workspace tree
 * walk measures neither. A lease whose inode budget exactly matches the slot's hard inode limit
 * therefore creates at most budget minus this many names — the names include the workspace
 * directory itself, which the walk counts as one name — before the kernel refuses one, the
 * provisioning rule the docs state, and a workload stopped at the limit leaves the measured tree
 * this many names short.
 */
export const SLOT_DIRECTORY_OVERHEAD_INODES = 2;

/**
 * The documented ceiling on one XFS buffered write's delalloc quota reservation. XFS reserves the
 * quota for a buffered write's whole remaining range and refuses the whole write when the
 * reservation fails, so a workload stopped by EDQUOT can leave the project up to one reservation
 * short of the hard limit. XFS caps the reservation at the filesystem's write I/O size (1 MiB by
 * default); this ceiling covers that bound with margin, and the byte saturation window widens by
 * it on XFS only. On a slot whose hard byte limit is smaller than the widening, every non-zero
 * exit would classify as quota — a documented cost of the all-or-nothing reservation, bounded by
 * the slot's own size.
 */
export const XFS_WRITE_RESERVATION_SLACK_BYTES = 4 * 1024 * 1024;

/**
 * True when the workspace tree's measured usage shows a slot's project quota reached its hard
 * limit. The kernel refuses a write that would pass the hard limit, so a workload stopped with
 * EDQUOT leaves the project at, or short of, the limit. Where short depends on the filesystem's
 * reservation granularity: ext4 reserves delalloc per page and stops within one page, while XFS
 * reserves the write's whole remaining range all or nothing and can stop up to one write
 * reservation short. The saturation window therefore reaches from the hard limit down by one
 * block of measurement slack, plus the directory blocks the slot's own directories charge to the
 * project on a block-charged filesystem (ext4), plus — on XFS, when the reader reports the XFS
 * statfs magic — one write reservation. The inode axis needs no such widening: the inode limit
 * is charged per name, never per range. A hard limit of zero — or, on the inode axis, of no more
 * than the directory overhead — is no usable limit and never saturates, and an unusable
 * measurement saturates nothing.
 */
export function slotQuotaSaturated(
  quota: SlotProjectQuota | undefined,
  usage: WorkspaceTreeUsage | undefined,
): boolean {
  if (quota === undefined || usage === undefined) return false;
  const blockBytes = quota.blockBytes ?? SLOT_QUOTA_BLOCK_TOLERANCE_BYTES;
  // One block of measurement slack, the directory blocks the two overhead directories charge to
  // the project on a block-charged filesystem, and on XFS one buffered write's delalloc
  // reservation, which the kernel can refuse whole and short of the hard limit.
  const bytesSlack =
    blockBytes * (1 + SLOT_DIRECTORY_OVERHEAD_INODES) +
    (quota.xfs === true ? XFS_WRITE_RESERVATION_SLACK_BYTES : 0);
  const bytes =
    quota.hardBytes !== undefined &&
    quota.hardBytes > 0 &&
    usage.bytes >= quota.hardBytes - bytesSlack;
  const inodes =
    quota.hardInodes !== undefined &&
    quota.hardInodes > SLOT_DIRECTORY_OVERHEAD_INODES &&
    usage.inodes >= quota.hardInodes - SLOT_DIRECTORY_OVERHEAD_INODES;
  return bytes || inodes;
}
