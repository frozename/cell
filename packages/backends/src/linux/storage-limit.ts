import type { BigIntStats } from "node:fs";

import { type FileHandle, open, realpath, stat, statfs } from "node:fs/promises";
import { dirname } from "node:path";

import type { StorageLimitStatus } from "./types.js";

import { missing } from "./dependency-inputs.js";
import { safeVolumeSource, text } from "./validation.js";

export const STORAGE_ISOLATION_REQUIRED_DETAIL =
  "storage isolation required: workspace and dependency cache roots share a filesystem with the Podman storage root and no project quota is active";

export const SLOT_QUOTA_REQUIRED_DETAIL =
  "storage isolation required: workspace slot pool is configured and no enforced project quota covers the slot directories";

export interface StorageProber {
  device(path: string): Promise<bigint>;
  projectQuotaActive(path: string): Promise<boolean>;
  /**
   * The project ID and inherit flag a slot directory carries, read without privilege. The
   * `project` argument is the ID the pool persists for the directory and implementations may
   * ignore it; the probe compares the returned ID against the persisted binding and requires the
   * inherit flag regardless. Undefined when the directory is missing, the filesystem does not
   * report project attributes, or the read fails; callers fail the slot closed.
   */
  slotProjectAttrs(directory: string, project: number): Promise<SlotProjectAttrs | undefined>;
  /**
   * The hard block and inode limits of the project quota assigned to a slot directory. Undefined
   * when the directory is missing or the limits cannot be read; callers fail the slot closed.
   */
  slotQuota(directory: string, project: number): Promise<SlotProjectQuota | undefined>;
}

/** The project ID and inherit flag a slot directory carries on its filesystem. */
export interface SlotProjectAttrs {
  readonly projectId: number;
  readonly projectInherit: boolean;
}

const LSATTR_TOOL = "/usr/bin/lsattr";

/** Every short flag e2fsprogs' print_flags can emit, plus "-" for an unset flag. */
const LSATTR_FLAG_CHARS = /^[suSDiadAcEjItTeCxFNPVm-]+$/u;

/**
 * Parses one line of `lsattr -p -d <directory>` output: the project ID in a five-column field,
 * then the flag string (`P` is project inheritance, `-` an unset flag), then the path. Only the
 * first two fields are read. Output that does not begin with a project ID field — an lsattr
 * without `-p`, a truncated line, or an error message — yields undefined, so the caller fails the
 * slot closed.
 */
export function parseLsattrProjectLine(output: string): SlotProjectAttrs | undefined {
  const tokens = (output.split("\n", 1)[0] ?? "").trim().split(/\s+/u);
  const project = tokens[0];
  const flags = tokens[1];
  if (project === undefined || flags === undefined) return undefined;
  if (!/^[0-9]+$/u.test(project)) return undefined;
  const projectId = Number(project);
  if (!Number.isSafeInteger(projectId)) return undefined;
  if (!LSATTR_FLAG_CHARS.test(flags)) return undefined;
  return { projectId, projectInherit: flags.includes("P") };
}

/**
 * Reads a slot directory's project ID and inherit flag without privilege: `lsattr -p -d` asks
 * the kernel for the directory's project xattr (FS_IOC_FSGETXATTR), which any user allowed to
 * read the directory may issue — no CAP_SYS_ADMIN and no quota tool. A missing directory, a
 * filesystem that does not report project attributes, a missing binary, or output that does not
 * parse all yield undefined, and the probe fails the slot closed.
 */
export async function readSlotProjectAttrs(
  directory: string,
): Promise<SlotProjectAttrs | undefined> {
  let real: string;
  try {
    real = await probedPath<Promise<string>, []>(directory, realpath);
  } catch {
    return undefined;
  }
  let report: { readonly code: number; readonly stdout: string } | undefined;
  try {
    const child = Bun.spawn({
      cmd: [LSATTR_TOOL, "-p", "-d", real],
      env: { LC_ALL: "C", PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    report = { code, stdout };
  } catch {
    return undefined;
  }
  if (report.code !== 0) return undefined;
  return parseLsattrProjectLine(report.stdout);
}

/**
 * The hard limits and current usage a slot's project quota carries. Undefined means absent or
 * unreadable. The usage columns are the evidence that the kernel enforced the quota: a write that
 * would pass the hard limit is refused, so usage plateaus just beneath it; a reader deriving the
 * limits from statfs reports no usage, because statfs does not expose it. blockBytes is the
 * filesystem block size the hard limits were derived in — the granularity a budget comparison can
 * agree on — and stays undefined for a prober that does not report it.
 */
export interface SlotProjectQuota {
  readonly hardBytes: number | undefined;
  readonly hardInodes: number | undefined;
  readonly usedBytes: number | undefined;
  readonly usedInodes: number | undefined;
  readonly blockBytes?: number;
}

const QUOTA_SIZE_UNITS = new Map<string, number>([
  ["b", 1],
  ["k", 1024],
  ["kb", 1024],
  ["ki", 1024],
  ["kib", 1024],
  ["m", 1024 ** 2],
  ["mb", 1024 ** 2],
  ["mi", 1024 ** 2],
  ["mib", 1024 ** 2],
  ["g", 1024 ** 3],
  ["gb", 1024 ** 3],
  ["gi", 1024 ** 3],
  ["gib", 1024 ** 3],
  ["t", 1024 ** 4],
  ["tb", 1024 ** 4],
  ["ti", 1024 ** 4],
  ["tib", 1024 ** 4],
]);

/** One quota report column: an explicit size, an explicit "no limit", or not a column at all. */
function quotaColumn(token: string): { readonly bytes: number | undefined } | undefined {
  if (/^(?:unlimited|-+)$/iu.test(token)) return { bytes: undefined };
  // Split the token into its numeric part and its unit suffix without a numeric regex.
  let digits = 0;
  while (digits < token.length && /[0-9.]/u.test(token[digits] ?? "")) digits += 1;
  const number = token.slice(0, digits);
  const unit = token.slice(digits).toLowerCase();
  if (number === "" || !/^[0-9.]+$/u.test(number)) return undefined;
  if (unit !== "" && !QUOTA_SIZE_UNITS.has(unit)) return undefined;
  const bytes = Number(number) * (unit === "" ? 1 : (QUOTA_SIZE_UNITS.get(unit) ?? 0));
  return Number.isSafeInteger(bytes) ? { bytes } : undefined;
}

/**
 * Parses a project quota report for one project: the project ID, then the used, soft and hard
 * block limits, then the used, soft and hard inode limits. Columns carry an optional binary unit
 * suffix, and "unlimited" means the limit is absent. A report that ends before the inode hard
 * limit column, or never names the project, yields no limits, so the caller fails the slot
 * closed.
 */
export function parseSlotProjectQuota(
  output: string,
  project: number,
): SlotProjectQuota | undefined {
  const columns: (number | undefined)[] = [];
  for (const line of output.split("\n")) {
    const tokens = line
      .trim()
      .split(/\s+/u)
      .filter((token) => token !== "");
    const body = tokens[0] === "Project" ? tokens.slice(1) : tokens;
    if (body[0] !== String(project)) continue;
    for (const token of body.slice(1)) {
      const column = quotaColumn(token);
      if (column === undefined) break;
      columns.push(column.bytes);
    }
    break;
  }
  if (columns.length < 6) return undefined;
  return {
    hardBytes: columns[2],
    hardInodes: columns[5],
    usedBytes: columns[0],
    usedInodes: columns[3],
  };
}

/** The statfs fields the slot limit reader consumes; a filesystem statfs result satisfies it. */
interface SlotStatfs {
  readonly bsize: number;
  readonly frsize: number;
  readonly blocks: number;
  readonly files: number;
}

/** The hard limits a statfs result reports for the directory's project. */
interface StatfsLimits {
  readonly blockBytes: number;
  readonly hardBytes: number;
  readonly hardInodes: number;
}

/**
 * The hard limits a statfs result reports: XFS, and ext4 mounted with prjquota, report the
 * project's block and inode hard limits as f_blocks * f_bsize and f_files. A zero block or file
 * count is never a real limit; a project without a hard limit reports the filesystem's own size,
 * which the caller detects by comparison.
 */
function statfsHardLimits(stats: SlotStatfs): StatfsLimits | undefined {
  // frsize is the fundamental block size; a filesystem reporting it zero falls back to bsize.
  const blockBytes = stats.frsize > 0 ? stats.frsize : stats.bsize;
  if (!Number.isSafeInteger(blockBytes) || blockBytes <= 0) return undefined;
  const hardBytes = stats.blocks * blockBytes;
  if (hardBytes === 0 || !Number.isSafeInteger(hardBytes)) return undefined;
  if (!Number.isSafeInteger(stats.files) || stats.files === 0) return undefined;
  return { blockBytes, hardBytes, hardInodes: stats.files };
}

function sameStatfsLimits(a: StatfsLimits, b: StatfsLimits): boolean {
  return (
    a.blockBytes === b.blockBytes && a.hardBytes === b.hardBytes && a.hardInodes === b.hardInodes
  );
}

/**
 * The nearest ancestor of the slot directory that does not carry the project inherit flag, or
 * undefined when there is none or its attributes cannot be read. Statfs on it reports the
 * filesystem's own size, the reference an unlimited project's result is compared against.
 */
async function nonProjectAncestor(
  readAttrs: (path: string) => Promise<SlotProjectAttrs | undefined>,
  directory: string,
): Promise<string | undefined> {
  let current = dirname(directory);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    if (current === "/") return undefined;
    const attrs = await readAttrs(current);
    if (attrs === undefined) return undefined;
    if (!attrs.projectInherit) return current;
    current = dirname(current);
  }
  return undefined;
}

/** The statfs and project-attribute reads the slot limit reader performs. */
interface SlotQuotaReaderDeps {
  readonly statfs: (path: string) => Promise<SlotStatfs>;
  readonly readAttrs: (path: string) => Promise<SlotProjectAttrs | undefined>;
}

/** The statfs hard limits for one path, or undefined when the statfs fails or reports none. */
async function statfsLimits(
  deps: SlotQuotaReaderDeps,
  path: string,
): Promise<StatfsLimits | undefined> {
  let stats: SlotStatfs;
  try {
    stats = await deps.statfs(path);
  } catch {
    return undefined;
  }
  return statfsHardLimits(stats);
}

/**
 * Builds a reader of a slot's project quota hard limits: statfs on the slot directory reports
 * the hard limits of the project the directory carries on XFS and on ext4 mounted with prjquota,
 * and neither read needs privilege. The directory must first carry the pool's project with the
 * inherit flag, or the statfs would report another project's limits or none. A result equal to
 * the filesystem's own statfs — what a project without a hard limit reports — or a zero limit is
 * treated as missing, and every unreadable step fails the slot closed.
 */
export function createSlotQuotaReader(
  deps: SlotQuotaReaderDeps,
): (directory: string, project: number) => Promise<SlotProjectQuota | undefined> {
  return async (directory: string, project: number) => {
    if (!Number.isSafeInteger(project) || project <= 0) return undefined;
    let real: string;
    try {
      real = await probedPath<Promise<string>, []>(directory, realpath);
    } catch {
      return undefined;
    }
    const attrs = await deps.readAttrs(real);
    if (attrs === undefined || !attrs.projectInherit || attrs.projectId !== project)
      return undefined;
    const limits = await statfsLimits(deps, real);
    if (limits === undefined) return undefined;
    // A project without a hard limit reports the filesystem's own size; compare against the
    // nearest ancestor without the inherit flag and treat filesystem-sized results as missing.
    const reference = await nonProjectAncestor(deps.readAttrs, real);
    if (reference === undefined) return undefined;
    const referenceLimits = await statfsLimits(deps, reference);
    if (referenceLimits === undefined || sameStatfsLimits(limits, referenceLimits))
      return undefined;
    return {
      hardBytes: limits.hardBytes,
      hardInodes: limits.hardInodes,
      usedBytes: undefined,
      usedInodes: undefined,
      blockBytes: limits.blockBytes,
    };
  };
}

/**
 * Reads the hard block and inode limits provisioning assigned to a slot's project quota,
 * rootlessly: statfs on the slot directory reports the project's limits on XFS and on ext4
 * mounted with prjquota, and the directory's project attributes are read with lsattr. A directory
 * that does not carry the pool's project, a project without a hard limit, a zero limit, or any
 * unreadable step yields undefined, and the caller fails the slot closed.
 */
export const readSlotProjectQuota = createSlotQuotaReader({
  statfs: (path) => statfs(path),
  readAttrs: readSlotProjectAttrs,
});

const MOUNTINFO_PATH = "/proc/self/mountinfo";
const MOUNTINFO_MAX_BYTES = 1_048_576;
const MAX_ANCESTOR_DEPTH = 64;

/** The prober only ever touches operator-configured roots and their ancestors. */
function probedPath<T, Args extends unknown[]>(
  path: string,
  operation: (path: string, ...args: Args) => T,
  ...args: Args
): T {
  if (path !== "/" && !safeVolumeSource(path))
    throw new Error("storage probe path is not a safe absolute path");
  return operation(path, ...args);
}

async function statDevice(path: string): Promise<bigint> {
  const info = await probedPath<Promise<BigIntStats>, [{ bigint: true }]>(path, stat, {
    bigint: true,
  });
  return info.dev;
}

/** A fresh install may not have created the configured root yet: inspect the nearest existing ancestor. */
async function nearestExisting<T>(path: string, inspect: (path: string) => Promise<T>): Promise<T> {
  let current = path;
  for (let depth = 0; ; depth += 1) {
    try {
      return await inspect(current);
    } catch (error) {
      if (!missing(error) || depth >= MAX_ANCESTOR_DEPTH) throw error;
      current = dirname(current);
    }
  }
}

async function device(path: string): Promise<bigint> {
  return await nearestExisting(path, statDevice);
}

async function readMountinfo(): Promise<string | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(MOUNTINFO_PATH, "r");
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  try {
    const contents = new Uint8Array(MOUNTINFO_MAX_BYTES);
    const { bytesRead } = await handle.read(contents, 0, MOUNTINFO_MAX_BYTES, null);
    if (bytesRead === MOUNTINFO_MAX_BYTES) {
      const tail = new Uint8Array(1);
      if ((await handle.read(tail, 0, 1, null)).bytesRead > 0) return undefined;
    }
    return text(contents.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

async function projectQuotaActive(path: string): Promise<boolean> {
  const mountinfo = await readMountinfo();
  if (mountinfo === undefined) return false;
  const realPath = await nearestExisting(
    path,
    async (p) => await probedPath<Promise<string>, []>(p, realpath),
  );
  return mountHasProjectQuota(mountinfo, realPath);
}

export const defaultStorageProber: StorageProber = {
  device,
  projectQuotaActive,
  slotProjectAttrs: readSlotProjectAttrs,
  slotQuota: readSlotProjectQuota,
};

function unescapeMountPoint(point: string): string {
  return point.replaceAll(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

function mountCovers(point: string, path: string): boolean {
  return point === "/" ? path.startsWith("/") : path === point || path.startsWith(`${point}/`);
}

/** Project quota only bounds writes when it is enforced: prjquota/pquota, never pqnoenforce. */
function enforcedProjectQuota(options: string): boolean {
  const fields = options.split(",");
  if (fields.includes("pqnoenforce")) return false;
  return fields.some(
    (field) => field === "prjquota" || field === "pquota" || field.startsWith("prjquota="),
  );
}

interface MountinfoEntry {
  readonly point: string;
  readonly mountOptions: string;
  readonly superOptions: string;
}

function mountinfoEntry(line: string): MountinfoEntry | undefined {
  const separator = line.indexOf(" - ");
  if (separator === -1) return undefined;
  const before = line.slice(0, separator).split(" ");
  const after = line.slice(separator + 3).split(" ");
  const point = before[4];
  const mountOptions = before[5];
  const superOptions = after[2];
  if (point === undefined || mountOptions === undefined || superOptions === undefined)
    return undefined;
  return { point: unescapeMountPoint(point), mountOptions, superOptions };
}

/** The mount entry whose point covers the path with the longest mount point wins. */
function coveringEntry(mountinfo: string, realPath: string): MountinfoEntry | undefined {
  let covering: MountinfoEntry | undefined;
  for (const line of mountinfo.split("\n")) {
    const parsed = mountinfoEntry(line);
    if (
      parsed !== undefined &&
      mountCovers(parsed.point, realPath) &&
      (covering === undefined || parsed.point.length > covering.point.length)
    )
      covering = parsed;
  }
  return covering;
}

export function mountHasProjectQuota(mountinfo: string, realPath: string): boolean {
  if (mountinfo.length > MOUNTINFO_MAX_BYTES) return false;
  const covering = coveringEntry(mountinfo, realPath);
  return (
    covering !== undefined &&
    (enforcedProjectQuota(covering.mountOptions) || enforcedProjectQuota(covering.superOptions))
  );
}

/** True when every configured slot directory sits under enforced project quota. */
async function slotsQuotaActive(
  prober: StorageProber,
  slots: readonly string[] | undefined,
): Promise<boolean> {
  if (slots === undefined) return true;
  const observed = await Promise.all(slots.map((slot) => prober.projectQuotaActive(slot)));
  return observed.every((active) => active);
}

export async function storageLimitStatus(
  prober: StorageProber,
  roots: {
    readonly workspaceRoot: string;
    readonly cacheRoot: string;
    readonly graphRoot: string;
    readonly slots: readonly string[] | undefined;
  },
): Promise<StorageLimitStatus> {
  const [workspaceQuota, cacheQuota, slotsQuota] = await Promise.all([
    prober.projectQuotaActive(roots.workspaceRoot),
    prober.projectQuotaActive(roots.cacheRoot),
    slotsQuotaActive(prober, roots.slots),
  ]);
  if (workspaceQuota && cacheQuota && slotsQuota) return "enforced";
  const [workspaceDev, cacheDev, graphDev] = await Promise.all([
    prober.device(roots.workspaceRoot),
    prober.device(roots.cacheRoot),
    prober.device(roots.graphRoot),
  ]);
  return workspaceDev !== graphDev && cacheDev !== graphDev ? "separated" : "unenforced";
}
