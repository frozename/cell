import {
  EntryMetadataSchema,
  isDeniedFileBasename,
  MAX_TRANSFER_BYTES,
  SyncPlanResponseSchema,
} from "@cell/contract";
import {
  type ArchiveEntry,
  type IsolationLeaseOptions,
  paxMilliseconds,
  SyncQuota,
  SyncReject,
} from "@cell/executor";

export type RemainingStorage = NonNullable<IsolationLeaseOptions["workspaceStorageRemaining"]>;

export type InstallEntry = {
  readonly path: string;
  readonly mode: number;
  readonly mtime: number;
} & (
  | { readonly type: "file"; readonly size: number }
  | { readonly type: "directory" }
  | { readonly type: "symlink"; readonly link: string }
);

export type WorkspaceBatch =
  | { readonly remove: readonly string[] }
  | { readonly install: readonly InstallEntry[]; readonly bytes: number };

export const batchExit = { reject: 20, quota: 21, cancelled: 22, unavailable: 23 };

function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

export function removalBatch(paths: readonly string[]): WorkspaceBatch {
  const sorted = [...paths].sort(comparePaths);
  if (!SyncPlanResponseSchema.shape.remove.safeParse(sorted).success) throw new SyncReject();
  return { remove: sorted.reverse() };
}

function toInstallEntry(entry: ArchiveEntry): InstallEntry {
  const value = EntryMetadataSchema.safeParse({
    path: entry.path,
    size: entry.size,
    mtime: timestamp(entry.mtime),
    mode: entry.type === "symlink" ? 0 : entry.mode,
  });
  if (!value.success || entry.sparse || entry.data.byteLength !== entry.size)
    throw new SyncReject();
  if (entry.type === "file" && !isDeniedFileBasename(entry.path))
    return { ...value.data, type: "file" };
  if (entry.size !== 0) throw new SyncReject();
  if (entry.type === "directory") return { ...value.data, type: "directory" };
  if (entry.type === "symlink" && entry.link !== undefined && linkText(entry.link))
    return { ...value.data, type: "symlink", link: entry.link };
  throw new SyncReject();
}

function timestamp(value: string): number {
  try {
    return Number(paxMilliseconds(value));
  } catch {
    throw new SyncReject();
  }
}

function linkText(link: string): boolean {
  // Only WorkspaceSync has the full desired tree needed for transitive validation.
  const components = link.split("/");
  return (
    !link.includes("\0") &&
    !/[\\\uD800-\uDFFF]/u.test(link) &&
    components.every((part) => {
      const folded = part.toLowerCase();
      return folded !== "" && folded !== ".git" && folded !== "node_modules";
    })
  );
}

export function installationBatch(
  entries: readonly ArchiveEntry[],
  remaining: RemainingStorage,
): WorkspaceBatch {
  const budget = remaining();
  if (
    !Number.isSafeInteger(budget.entries) ||
    budget.entries < 0 ||
    !Number.isSafeInteger(budget.bytes) ||
    budget.bytes < 0
  )
    throw new SyncReject();
  if (entries.length > Math.min(budget.entries, 100_000)) throw new SyncQuota();

  const paths = new Set<string>();
  let bytes = 0;
  const install = entries.map((entry) => {
    const validated = toInstallEntry(entry);
    if (paths.has(validated.path)) throw new SyncReject();
    paths.add(validated.path);
    bytes += entry.size;
    if (bytes > Math.min(budget.bytes, MAX_TRANSFER_BYTES)) throw new SyncQuota();
    return validated;
  });
  if (!SyncPlanResponseSchema.shape.need.safeParse([...paths].sort(comparePaths)).success)
    throw new SyncReject();
  return { install, bytes };
}
