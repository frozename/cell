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
 * the kernel for the directory's project xattr (FS_IOC_FSGETXATTR) and its flag bits
 * (FS_IOC_GETFLAGS), both of which any user allowed to read the directory may issue — no
 * CAP_SYS_ADMIN and no quota tool. Note that XFS reports the `P` inherit flag from the flag
 * string only on kernel 5.13 and later, where the XFS flag ioctls were unified with the fileattr
 * layer; on older XFS kernels the flag never appears and every slot fails closed. A missing
 * directory, a filesystem that does not report project attributes, a missing binary, or output
 * that does not parse all yield undefined, and the probe fails the slot closed.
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
 * The limits a slot's project quota carries, as `statfs` reports them. Undefined means absent or
 * unreadable. A zero limit is no limit, not a budget of zero. blockBytes is the filesystem block
 * size the limits were derived in — the granularity a budget comparison and a saturation
 * measurement can agree on — and stays undefined for a prober that does not report it.
 *
 * These are the project's hard limits only when both soft limits are unset, which provisioning
 * must guarantee (`bsoft=isoft=0`): `statfs` reports the soft limit whenever one is set — XFS
 * answers `soft ? soft : hard`, ext4 the lesser non-zero of soft and hard — and a rootless
 * reader cannot tell the two apart. With a soft limit set, the number read here lets writes
 * continue to the hard limit until the grace period expires, and the overrun is caught only
 * after the fact by the budget breach check.
 *
 * `xfs` is true when the slot's filesystem reports the XFS statfs magic, false for every other
 * filesystem. It reports the slot's filesystem only: the saturation measurement widens its byte
 * window by one write reservation on every filesystem, so nothing branches on this flag.
 */
export interface SlotProjectQuota {
  readonly hardBytes: number | undefined;
  readonly hardInodes: number | undefined;
  readonly blockBytes?: number;
  readonly xfs?: boolean;
}

/** The statfs fields the slot limit reader consumes; a filesystem statfs result satisfies it. */
interface SlotStatfs {
  readonly type: number;
  readonly bsize: number;
  readonly frsize: number;
  readonly blocks: number;
  readonly files: number;
}

/** The XFS statfs magic (XFS_SUPER_MAGIC), reported for every XFS filesystem. */
const XFS_STATFS_MAGIC = 0x58465342;

/** The hard limits a statfs result reports for the directory's project. */
interface StatfsLimits {
  readonly blockBytes: number;
  readonly hardBytes: number;
  readonly hardInodes: number;
  readonly xfs: boolean;
}

/**
 * The limits a statfs result reports for the directory's project: XFS, and ext4 mounted with
 * prjquota, report the project's block limit as f_blocks * f_bsize and its inode limit as
 * f_files — the soft limit when one is set, the hard limit otherwise. A zero block or file count
 * is never a real limit; a project without a limit reports the filesystem's own size, which the
 * caller detects by comparison.
 *
 * Known limit, no code change: f_files reports whichever limit is visible at the moment of the
 * statfs, so a soft limit changed by an operator between the probe and the comparison leaves the
 * reported limit stale, and a change that returns the value to its original state (ABA) cannot be
 * detected by re-reading. The probe result is trusted as the single snapshot.
 */
function statfsHardLimits(stats: SlotStatfs): StatfsLimits | undefined {
  // frsize is the fundamental block size; a filesystem reporting it zero falls back to bsize.
  const blockBytes = stats.frsize > 0 ? stats.frsize : stats.bsize;
  if (!Number.isSafeInteger(blockBytes) || blockBytes <= 0) return undefined;
  const hardBytes = stats.blocks * blockBytes;
  if (hardBytes === 0 || !Number.isSafeInteger(hardBytes)) return undefined;
  if (!Number.isSafeInteger(stats.files) || stats.files === 0) return undefined;
  return { blockBytes, hardBytes, hardInodes: stats.files, xfs: stats.type === XFS_STATFS_MAGIC };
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

/**
 * True when the slot's nearest ancestor without the project inherit flag sits on another device
 * than the slot. The limit reader bounds a filesystem-sized statfs result against that
 * ancestor's filesystem, and a reference on another filesystem says nothing about the slot's
 * quota, so the slot's limits read as missing. A dedicated quota filesystem whose mount root
 * itself carries the inherit flag leaves every slot below it exactly this way: the walk finds an
 * untagged directory only above the mount boundary, on another device, and no same-filesystem
 * reference ever bounds the slot.
 */
export async function slotReferenceOnAnotherFilesystem(
  readAttrs: (path: string) => Promise<SlotProjectAttrs | undefined>,
  dev: (path: string) => Promise<bigint>,
  directory: string,
): Promise<boolean> {
  const reference = await nonProjectAncestor(readAttrs, directory);
  if (reference === undefined) return false;
  return (await dev(directory)) !== (await dev(reference));
}

/** The statfs and project-attribute reads the slot limit reader performs. */
interface SlotQuotaReaderDeps {
  readonly statfs: (path: string) => Promise<SlotStatfs>;
  readonly readAttrs: (path: string) => Promise<SlotProjectAttrs | undefined>;
  /** The device the path's filesystem lives on, so the reference can be checked for sameness. */
  readonly dev: (path: string) => Promise<bigint>;
}

/**
 * Whether the project at one path carries a fixed limit on an axis: the count must hold across
 * two reads of the directory — a count that drifts is the filesystem's own, computed between
 * reads the way an XFS inode count is — and differ from the non-project reference's. A project
 * without a limit on the axis reports the filesystem's own count, which is a missing limit.
 */
function hasFixedLimit(first: number, second: number, reference: number): boolean {
  return first === second && first !== reference;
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
 * Builds a reader of a slot's project quota limits: statfs on the slot directory reports the
 * project's limits on XFS and on ext4 mounted with prjquota, and neither read needs privilege.
 * The directory must first carry the pool's project with the inherit flag, or the statfs would
 * report another project's limits or none. Each axis is decided against the filesystem's own
 * statfs independently: a count equal to the reference's, or one that drifts between two reads
 * of the slot, is a missing limit the way a project without a limit reports the filesystem's
 * own size. A slot limited on one axis only reports `undefined` on the other, a slot missing
 * both axes, a zero limit and every unreadable step fail the slot closed, and a reference that
 * lives on another device — which says nothing about this slot's filesystem — fails closed too.
 *
 * `statfs` reports the project's soft limit whenever one is set and the hard limit otherwise, and
 * a rootless reader cannot distinguish the two. The reader therefore treats the reported number
 * as enforced only under the operator requirement documented in the storage docs: provisioning
 * leaves both soft limits unset (`bsoft=isoft=0`), so the reported number is the hard limit.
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
    // A reference on another device — a pool root tagged at a mount root, say — says nothing
    // about this slot's filesystem, so the comparison fails closed rather than proving nothing.
    if ((await deps.dev(real)) !== (await deps.dev(reference))) return undefined;
    const referenceLimits = await statfsLimits(deps, reference);
    if (referenceLimits === undefined) return undefined;
    // The slot is read twice, with the reference read between the two: a count that drifts
    // between them is the filesystem's own, computed between reads — an XFS inode count is —
    // and cannot be a fixed project limit. Reading the reference between the slot reads keeps a
    // count that grows during the reference walk visible as drift, where back-to-back slot
    // reads would both see the pre-growth count.
    const reread = await statfsLimits(deps, real);
    if (reread === undefined) return undefined;
    const hardBytes = hasFixedLimit(limits.hardBytes, reread.hardBytes, referenceLimits.hardBytes)
      ? limits.hardBytes
      : undefined;
    const hardInodes = hasFixedLimit(
      limits.hardInodes,
      reread.hardInodes,
      referenceLimits.hardInodes,
    )
      ? limits.hardInodes
      : undefined;
    // A slot missing both axes proves no limit at all and fails closed like an unreadable read.
    if (hardBytes === undefined && hardInodes === undefined) return undefined;
    return { hardBytes, hardInodes, blockBytes: limits.blockBytes, xfs: limits.xfs };
  };
}

/**
 * Reads the block and inode limits provisioning assigned to a slot's project quota,
 * rootlessly: statfs on the slot directory reports the project's limits on XFS and on ext4
 * mounted with prjquota — the soft limit when one is set, which is why provisioning must leave
 * both soft limits at zero — and the directory's project attributes are read with lsattr. A
 * directory that does not carry the pool's project, a project without a limit, a zero limit, or
 * any unreadable step yields undefined, and the caller fails the slot closed.
 */
export const readSlotProjectQuota = createSlotQuotaReader({
  statfs: (path) => statfs(path),
  readAttrs: readSlotProjectAttrs,
  dev: statDevice,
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

type MountTableRead = (
  buffer: Uint8Array,
  offset: number,
  length: number,
) => Promise<{ readonly bytesRead: number }>;

/**
 * Reads the mount table until the reader reports its end: the kernel returns it in pieces, so a
 * short read is not the whole table. Undefined when the table is larger than the cap, because a
 * truncated table cannot prove which mount covers a path.
 */
export async function readMountTable(read: MountTableRead): Promise<string | undefined> {
  // One byte past the cap tells a table that fills the cap from one that exceeds it.
  const contents = new Uint8Array(MOUNTINFO_MAX_BYTES + 1);
  let length = 0;
  while (length < contents.length) {
    const { bytesRead } = await read(contents, length, contents.length - length);
    if (bytesRead === 0) return text(contents.subarray(0, length));
    length += bytesRead;
  }
  return undefined;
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
    return await readMountTable((buffer, offset, length) =>
      handle.read(buffer, offset, length, null),
    );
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

/**
 * The mount entry whose point covers the path with the longest mount point wins. Of two mounts at
 * one point the later is in effect: it was mounted over the earlier.
 */
function coveringEntry(mountinfo: string, realPath: string): MountinfoEntry | undefined {
  let covering: MountinfoEntry | undefined;
  for (const line of mountinfo.split("\n")) {
    const parsed = mountinfoEntry(line);
    if (
      parsed !== undefined &&
      mountCovers(parsed.point, realPath) &&
      (covering === undefined || parsed.point.length >= covering.point.length)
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
