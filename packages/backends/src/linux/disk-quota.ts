import type { Resources } from "@cell/contract";
import type {
  ArchiveEntry,
  InspectedEntry,
  IsolationUnit,
  RevalidationRow,
  SuppliedContent,
  WorkspaceStorageBudget,
  WorkspaceTreeUsage,
} from "@cell/executor";

import type { SlotProjectQuota } from "./storage-limit.js";
import type { RemainingStorage } from "./workspace-protocol.js";

type WorkspaceApplier = NonNullable<IsolationUnit["workspaceApplier"]>;
type ManifestEntryHint = Parameters<NonNullable<WorkspaceApplier["inspect"]>>[1];
type InspectedEntries = readonly InspectedEntry[];
type RevalidationRows = readonly RevalidationRow[];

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
      supplied?: SuppliedContent,
    ): Promise<void> => {
      await refresh();
      await applier.installEntries(entries, signal, supplied);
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
  if (applier.inspectComplete !== undefined) {
    wrapped.inspectComplete = async (signal: AbortSignal): Promise<RevalidationRows> => {
      const rows = await applier.inspectComplete?.(signal);
      if (rows === undefined) throw new Error("workspace applier lost its complete inspector");
      return rows;
    };
  }
  if (applier.applyBatch !== undefined) {
    wrapped.applyBatch = async (
      remove: readonly string[],
      entries: readonly ArchiveEntry[],
      signal: AbortSignal,
      prepare: Parameters<NonNullable<WorkspaceApplier["applyBatch"]>>[3],
      supplied?: SuppliedContent,
    ): Promise<void> => {
      await refresh();
      await applier.applyBatch?.(remove, entries, signal, prepare, supplied);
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
 * The page count a filesystem can delalloc-reserve for one buffered write and refuse whole: XFS
 * reserves up to MAX_WRITEBACK_PAGES (1024) pages per buffered write, and ext4 on kernels with
 * large folios fails a whole folio chunk — up to 2 MiB — with EDQUOT, so the reservation bound is
 * a page multiple on both. O_DIRECT writes reserve no delalloc range and the kernel refuses them
 * at the limit itself, so they are not bounded by this.
 */
const WRITE_RESERVATION_MAX_PAGES = 1024;

/**
 * The ceiling on one buffered write's delalloc quota reservation: no supported host reserves more
 * than WRITE_RESERVATION_MAX_PAGES pages of the largest page size any supported host uses
 * (TMPFS_PAGE_ALIGN_BYTES), because the reservation is bounded by pages, not by the write I/O
 * size. The byte saturation window widens by it on every filesystem, not XFS only: ext4 with
 * large folios fails a whole folio chunk with EDQUOT, and a 64 KiB-page kernel stops more than
 * three blocks short. Reading the host page size instead (getconf PAGESIZE) would make the
 * classification window vary per host and put a subprocess on the post-execution failure path,
 * so the bound derives from the documented page-size ceiling and holds on every supported host.
 */
const WRITE_RESERVATION_BOUND_BYTES = WRITE_RESERVATION_MAX_PAGES * TMPFS_PAGE_ALIGN_BYTES;

/**
 * The write-reservation slack never exceeds one slot's hard byte limit divided by this divisor.
 * The saturation window must stay a strict subset of the slot: uncapped slack could swallow a
 * whole small slot and classify every non-zero exit as quota. Capping — rather than refusing
 * slots smaller than the slack at probe time — keeps the bound inside the measurement instead of
 * changing which pools the probe admits, and costs only that a workload truly stopped on a slot
 * smaller than eight times the bound keeps its own exit code instead of the quota code.
 */
const WRITE_RESERVATION_SLOT_DIVISOR = 8;

/**
 * True when the workspace tree's measured usage shows a slot's project quota reached its hard
 * limit. The kernel refuses a write that would pass the hard limit, so a workload stopped with
 * EDQUOT leaves the project at, or short of, the limit. Where short depends on the filesystem's
 * reservation granularity: ext4 reserves delalloc per page and stops within one page, while XFS
 * reserves up to 1024 pages per buffered write and refuses the whole reservation, and ext4 with
 * large folios fails a whole folio chunk the same way. The saturation window therefore reaches
 * from the hard limit down by one block of measurement slack, plus the directory blocks the
 * slot's own directories charge to the project on a block-charged filesystem (ext4), plus — on
 * every filesystem, not XFS only — one buffered write's delalloc reservation, capped at one
 * slot's hard byte limit divided by WRITE_RESERVATION_SLOT_DIVISOR so the window can never
 * swallow a whole small slot. O_DIRECT writes are not bounded by the widening: they reserve no
 * delalloc range and stop at the limit itself. The inode axis needs no such widening: the inode
 * limit is charged per name, never per range. A hard limit of zero — or, on the inode axis, of
 * no more than the directory overhead — is no usable limit and never saturates, and an unusable
 * measurement saturates nothing.
 */
export function slotQuotaSaturated(
  quota: SlotProjectQuota | undefined,
  usage: WorkspaceTreeUsage | undefined,
): boolean {
  if (quota === undefined || usage === undefined) return false;
  const blockBytes = quota.blockBytes ?? SLOT_QUOTA_BLOCK_TOLERANCE_BYTES;
  // One block of measurement slack, the directory blocks the two overhead directories charge to
  // the project on a block-charged filesystem, and one buffered write's delalloc reservation,
  // which the kernel can refuse whole and short of the hard limit on every filesystem, capped at
  // a fraction of the slot's hard limit so the window never swallows a whole small slot.
  const reservationSlack =
    quota.hardBytes !== undefined && quota.hardBytes > 0
      ? Math.min(
          WRITE_RESERVATION_BOUND_BYTES,
          Math.max(1, Math.floor(quota.hardBytes / WRITE_RESERVATION_SLOT_DIVISOR)),
        )
      : 0;
  const bytesSlack = blockBytes * (1 + SLOT_DIRECTORY_OVERHEAD_INODES) + reservationSlack;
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
