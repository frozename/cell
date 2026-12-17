import type { Resources } from "@cell/contract";

import type { IdMap } from "./probe-data.js";

import { diskGiBToBytes, TMPFS_PAGE_ALIGN_BYTES, tmpfsMountSizes } from "./disk-quota.js";

export interface Inspection {
  readonly Mounts?: readonly {
    readonly Type?: string;
    readonly Source?: string;
    readonly Destination?: string;
    readonly RW?: boolean;
    readonly Mode?: string;
    readonly Options?: readonly string[];
  }[];
  readonly Config?: { readonly User?: string };
  readonly EffectiveCaps?: readonly string[] | null;
  readonly IdMappings?: { readonly UIDMap?: readonly IdMap[]; readonly GIDMap?: readonly IdMap[] };
  readonly HostConfig?: {
    readonly Binds?: readonly string[];
    readonly Tmpfs?: Readonly<Record<string, string>>;
    readonly CapDrop?: readonly string[];
    readonly NetworkMode?: string;
    readonly UsernsMode?: string;
    readonly Privileged?: boolean;
    readonly SecurityOpt?: readonly string[];
    readonly User?: string;
    readonly ReadonlyRootfs?: boolean;
    readonly Memory?: number;
    readonly PidsLimit?: number;
    readonly NanoCpus?: number;
    readonly CpuQuota?: number;
    readonly CpuPeriod?: number;
  };
}

function diagnosticValue(value: string | undefined): string {
  if (value === undefined) return "missing";
  const bounded = value.slice(0, 80);
  return bounded.includes("/") ? "[path-containing value]" : bounded;
}

function mapsSandboxIdentity(maps: readonly IdMap[] | undefined): boolean {
  return (
    maps?.some((mapping) => {
      const containerId = mapping.container_id;
      const hostId = mapping.host_id;
      const size = mapping.size;
      return (
        containerId !== undefined &&
        hostId !== undefined &&
        size !== undefined &&
        containerId <= 1000 &&
        containerId + size > 1000 &&
        hostId + (1000 - containerId) >= 1 &&
        !maps.some(
          (range) =>
            range.host_id !== undefined &&
            range.size !== undefined &&
            range.host_id <= 0 &&
            range.host_id + range.size > 0,
        )
      );
    }) ?? false
  );
}

export function probeResourceReason(
  config: Inspection["HostConfig"],
  limits: Resources,
): string | undefined {
  const memory = limits.memGiB * 1024 ** 3;
  if (config?.Memory !== memory)
    return `probe memory limit: observed ${String(config?.Memory)}, expected ${String(memory)}`;
  if (config.PidsLimit !== limits.pids)
    return `probe pids limit: observed ${String(config.PidsLimit)}, expected ${String(limits.pids)}`;
  const nanoCpus = (limits.cpuPct / 100) * 1_000_000_000;
  if (
    config.NanoCpus !== nanoCpus &&
    !(config.CpuQuota === limits.cpuPct * 1000 && config.CpuPeriod === 100_000)
  )
    return `probe cpu limit: observed ${String(config.NanoCpus ?? `${String(config.CpuQuota)}/${String(config.CpuPeriod)}`)}, expected ${String(nanoCpus)} nanocpus`;
  return undefined;
}

/**
 * The slack a reported tmpfs size may carry around the requested split: the kernel rounds size=
 * up to whole pages, and a correctly applied page-aligned split is reported back exactly, so any
 * deviation of more than one page means the runner clamped or ignored the size.
 */
const TMPFS_SIZE_SLACK_BYTES = 65_536;

/**
 * Verifies the effective tmpfs sizes inside the unit from `df -B1` output: each mount must report
 * the page-aligned split the backend requested, within one page of slack. The kernel rounds size=
 * up to whole pages, so the requested split is rounded up here too and a correctly applied limit
 * reports back unchanged; a runner that clamped or ignored the size beyond the slack is the only
 * other outcome, and it makes the probe fail.
 */
export function probeTmpfsSizesReason(output: string, limits: Resources): string | undefined {
  if (limits.diskGiB === undefined) return undefined;
  const expected = tmpfsMountSizes(diskGiBToBytes(limits.diskGiB), TMPFS_PAGE_ALIGN_BYTES);
  const sizes = new Map<string, number>();
  for (const line of output.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const mount = fields[fields.length - 1];
    const size = Number(fields[1]);
    if ((mount === "/tmp" || mount === "/home/sandbox") && Number.isFinite(size)) {
      sizes.set(mount, size);
    }
  }
  for (const [destination, bytes] of [
    ["/tmp", expected.tmp],
    ["/home/sandbox", expected.home],
  ] as const) {
    const observed = sizes.get(destination);
    if (observed === undefined) {
      return `probe tmpfs size for ${destination}: observed missing, expected the page-aligned split ${String(bytes)}`;
    }
    if (observed > bytes + TMPFS_SIZE_SLACK_BYTES) {
      return `probe tmpfs size for ${destination}: observed ${String(observed)}, expected the page-aligned split ${String(bytes)} within ${String(TMPFS_SIZE_SLACK_BYTES)} bytes`;
    }
    if (bytes - observed > TMPFS_SIZE_SLACK_BYTES) {
      return `probe tmpfs size for ${destination}: observed ${String(observed)}, expected the page-aligned split ${String(bytes)} within ${String(TMPFS_SIZE_SLACK_BYTES)} bytes`;
    }
  }
  return undefined;
}

/**
 * Verifies the effective tmpfs inode caps inside the unit from `df -i` output: tmpfs reports its
 * nr_inodes cap as the filesystem's total inode count, so each mount must report exactly the
 * split the backend requested. A runner that dropped or changed the cap reports a different
 * total (an uncapped tmpfs reports a RAM-derived default), and the probe fails.
 */
export function probeTmpfsInodesReason(output: string, limits: Resources): string | undefined {
  if (limits.inodes === undefined) return undefined;
  const expected = tmpfsMountSizes(limits.inodes);
  const totals = new Map<string, number>();
  for (const line of output.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const mount = fields[fields.length - 1];
    const total = Number(fields[1]);
    if ((mount === "/tmp" || mount === "/home/sandbox") && Number.isSafeInteger(total)) {
      totals.set(mount, total);
    }
  }
  for (const [destination, inodes] of [
    ["/tmp", expected.tmp],
    ["/home/sandbox", expected.home],
  ] as const) {
    const observed = totals.get(destination);
    if (observed !== inodes) {
      return `probe tmpfs inodes for ${destination}: observed ${observed === undefined ? "missing" : String(observed)}, expected the split ${String(inodes)}`;
    }
  }
  return undefined;
}

export function probeConfigurationReason(values: readonly Inspection[]): string | undefined {
  const value = values[0];
  if (value === undefined) return "probe inspection: observed no units, expected one";
  if (values.length !== 1)
    return `probe inspection: observed ${String(values.length)} units, expected 1`;
  const config = value.HostConfig;
  if (config?.NetworkMode !== "none")
    return `probe network: observed ${diagnosticValue(config?.NetworkMode)}, expected none`;
  if (config.Privileged !== false)
    return `probe privileged mode: observed ${String(config.Privileged)}, expected false`;
  if (
    config.CapDrop === undefined ||
    config.CapDrop.length === 0 ||
    !config.CapDrop.every((capability) => /^CAP_[A-Z0-9_]+$/.test(capability))
  )
    return `probe capability drop: observed ${String(config.CapDrop?.length ?? "missing")} entries, expected named dropped capabilities`;
  if (config.UsernsMode !== "private")
    return `probe user namespace: observed ${String(config.UsernsMode)}, expected private`;
  if (value.Config?.User !== "1000:1000")
    return `probe user: observed ${diagnosticValue(value.Config?.User)}, expected 1000:1000`;
  if (
    value.EffectiveCaps !== undefined &&
    value.EffectiveCaps !== null &&
    value.EffectiveCaps.length !== 0
  )
    return `probe effective capabilities: observed ${String(value.EffectiveCaps.length)}, expected 0`;
  if (config.ReadonlyRootfs !== true)
    return `probe read-only rootfs: observed ${String(config.ReadonlyRootfs)}, expected true`;
  if (config.SecurityOpt?.includes("no-new-privileges") !== true)
    return `probe security option: observed ${diagnosticValue(config.SecurityOpt?.join(","))}, expected no-new-privileges`;
  return undefined;
}

export function probeCgroupParentReason(
  observed: string,
  expectedSlice: string,
): string | undefined {
  const bounded = observed.trim().slice(0, 160) || "empty output";
  const cgroupPath = observed
    .split("\n")
    .map((line) => line.split("::")[1])
    .find((path) => path !== undefined);
  if (cgroupPath === undefined)
    return `probe cgroup parent: observed ${bounded}, expected a cgroup v2 path under ${expectedSlice}`;
  if (!cgroupPath.split("/").includes(expectedSlice))
    return `probe cgroup parent: observed ${bounded}, expected the unit's cgroup under ${expectedSlice}`;
  return undefined;
}

export function probeCapEffReason(capEff: string | undefined): string | undefined {
  return capEff === "0000000000000000"
    ? undefined
    : `probe CapEff: observed ${String(capEff)}, expected 0000000000000000`;
}

export function probeIdentityReason(
  identity: { readonly uid: number; readonly gid: number },
  serviceUid: number,
  serviceGid: number,
  uidMap: readonly IdMap[] | undefined,
  gidMap: readonly IdMap[] | undefined,
): string | undefined {
  if (identity.uid !== serviceUid)
    return `probe service uid: observed ${String(identity.uid)}, expected ${String(serviceUid)}`;
  if (identity.gid !== serviceGid)
    return `probe service gid: observed ${String(identity.gid)}, expected ${String(serviceGid)}`;
  if (!mapsSandboxIdentity(uidMap))
    return `probe uid map: observed ${String(uidMap?.length ?? "missing")} ranges, expected an unprivileged mapping for uid 1000`;
  if (!mapsSandboxIdentity(gidMap))
    return `probe gid map: observed ${String(gidMap?.length ?? "missing")} ranges, expected an unprivileged mapping for gid 1000`;
  return undefined;
}

/** The in-unit mode, owner, and group each sandbox tmpfs root must carry, as `stat -c '%n %a %u %g'` prints them. */
const TMPFS_ROOT_STAT: Readonly<Record<string, string>> = {
  "/tmp": "1777 1000 1000",
  "/home/sandbox": "700 1000 1000",
};

interface MountInfoEntry {
  readonly options: readonly string[];
  readonly fstype: string | undefined;
}

/** The topmost /proc/self/mountinfo entry per sandbox tmpfs destination. */
function sandboxMountInfo(mountinfo: string): Map<string, MountInfoEntry> {
  const mounts = new Map<string, MountInfoEntry>();
  for (const line of mountinfo.split("\n")) {
    const [before, after] = line.split(" - ");
    const fields = before?.trim().split(" ") ?? [];
    const mountPoint = fields[4];
    if (after === undefined || mountPoint === undefined || !(mountPoint in TMPFS_ROOT_STAT))
      continue;
    mounts.set(mountPoint, {
      options: (fields[5] ?? "").split(","),
      fstype: after.trim().split(" ")[0],
    });
  }
  return mounts;
}

/** The `stat -c '%n %a %u %g'` remainder per path. */
function statLines(stats: string): Map<string, string> {
  const observed = new Map<string, string>();
  for (const line of stats.split("\n")) {
    const [name, ...rest] = line.trim().split(/\s+/);
    if (name !== undefined) observed.set(name, rest.join(" "));
  }
  return observed;
}

function tmpfsMountEntryReason(
  destination: string,
  mount: MountInfoEntry | undefined,
): string | undefined {
  const required = ["rw", "noexec", "nosuid", "nodev"];
  if (mount?.fstype === "tmpfs" && required.every((option) => mount.options.includes(option)))
    return undefined;
  const observed =
    mount === undefined
      ? "missing"
      : `${String(mount.fstype).slice(0, 16)} ${mount.options.join(",").slice(0, 120)}`;
  return `probe tmpfs mount for ${destination}: observed ${observed}, expected tmpfs rw,noexec,nosuid,nodev`;
}

/**
 * Verifies the sandbox tmpfs mounts from inside the unit: each destination's topmost mount in
 * /proc/self/mountinfo must be a tmpfs mounted rw with noexec, nosuid, and nodev, and `stat`
 * must report the mode and the sandbox uid and gid on its root. The inspection only echoes the
 * requested options; this is what the unit actually sees.
 */
export function probeTmpfsMountsReason(mountinfo: string, stats: string): string | undefined {
  const mounts = sandboxMountInfo(mountinfo);
  const observedStats = statLines(stats);
  for (const [destination, expectedStat] of Object.entries(TMPFS_ROOT_STAT)) {
    const mountProblem = tmpfsMountEntryReason(destination, mounts.get(destination));
    if (mountProblem !== undefined) return mountProblem;
    const observed = observedStats.get(destination);
    if (observed !== expectedStat)
      return `probe tmpfs owner for ${destination}: observed ${observed === undefined ? "missing" : observed.slice(0, 40)}, expected mode, uid, gid ${expectedStat}`;
  }
  return undefined;
}
