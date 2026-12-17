import type { Resources } from "@cell/contract";

import type { CommandRequest, CommandResult } from "./process.js";

import { diskGiBToBytes, TMPFS_PAGE_ALIGN_BYTES, tmpfsMountSizes } from "./disk-quota.js";
import { text } from "./validation.js";

/** The sandbox's two size- and inode-bounded mounts, the mode each root carries, and its volume suffix. */
export const SANDBOX_TMPFS_MOUNTS = [
  { destination: "/tmp", mode: "1777", suffix: "tmp" },
  { destination: "/home/sandbox", mode: "0700", suffix: "home" },
] as const;

export interface SandboxTmpfsVolume {
  readonly name: string;
  readonly destination: string;
  readonly mode: string;
  readonly bytes?: number | undefined;
  readonly inodes?: number | undefined;
}

interface Commands {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

/**
 * The per-unit tmpfs volumes. Podman 4.9.3 runs both --tmpfs and --mount type=tmpfs options
 * through an allowlist with no inode option (and --tmpfs has no uid= or gid= there either), so
 * neither can carry the inode cap. Each sandbox mount is therefore a local-driver volume of type
 * tmpfs, named after its unit: Podman hands the volume's o= options to mount(8) as given, so
 * size= and nr_inodes= reach the kernel tmpfs mount. Podman unmounts the volume when the unit
 * stops and mounts it empty when the unit starts, so stopping and starting the unit clears it like
 * a plain tmpfs; podman restart keeps it mounted.
 *
 * The disk budget splits across the two mounts, /tmp taking the floor of the split and
 * /home/sandbox the remainder; each half is rounded up to a page multiple because the kernel
 * rounds size= up to whole pages and reports the rounded-up value back. The inode budget splits
 * the same way, unrounded. An omitted diskGiB or inodes keeps tmpfs's default size or inode count.
 */
export function sandboxTmpfsVolumes(container: string, limits: Resources): SandboxTmpfsVolume[] {
  const disk =
    limits.diskGiB === undefined
      ? undefined
      : tmpfsMountSizes(diskGiBToBytes(limits.diskGiB), TMPFS_PAGE_ALIGN_BYTES);
  const inodes = limits.inodes === undefined ? undefined : tmpfsMountSizes(limits.inodes);
  return SANDBOX_TMPFS_MOUNTS.map(({ destination, mode, suffix }) => {
    const isTmp = suffix === "tmp";
    return {
      name: `${container}-${suffix}`,
      destination,
      mode,
      bytes: isTmp ? disk?.tmp : disk?.home,
      inodes: isTmp ? inodes?.tmp : inodes?.home,
    };
  });
}

/**
 * The `podman volume create` argv for one tmpfs volume. uid=0,gid=0 (the service user inside
 * Podman's user namespace) also mark the volume as already owned, so Podman skips its first-use
 * chown, which would otherwise copy the image directory's owner and mode onto the mount root;
 * U=true on the mount then chowns the root to the sandbox user on every start.
 */
export function tmpfsVolumeCreateArgv(volume: SandboxTmpfsVolume): string[] {
  // size=0 and nr_inodes=0 both mean "no limit" to tmpfs, so a split that rounds to zero refuses
  // the unit instead of mounting it unbounded.
  if (volume.bytes !== undefined && (!Number.isSafeInteger(volume.bytes) || volume.bytes < 1))
    throw new Error("invalid tmpfs size limit");
  if (volume.inodes !== undefined && (!Number.isSafeInteger(volume.inodes) || volume.inodes < 1))
    throw new Error("invalid tmpfs inode limit");
  const options = [
    "uid=0",
    "gid=0",
    `mode=${volume.mode}`,
    "noexec",
    "nosuid",
    "nodev",
    ...(volume.bytes === undefined ? [] : [`size=${String(volume.bytes)}`]),
    ...(volume.inodes === undefined ? [] : [`nr_inodes=${String(volume.inodes)}`]),
  ];
  return [
    "volume",
    "create",
    "--driver",
    "local",
    "--opt",
    "type=tmpfs",
    "--opt",
    "device=tmpfs",
    "--opt",
    `o=${options.join(",")}`,
    volume.name,
  ];
}

/**
 * The --mount value binding one tmpfs volume into the unit: writable, noexec, nosuid and nodev
 * on the bind as on the tmpfs, and U=true to chown the root to the exec user on every start.
 */
export function sandboxTmpfsMount(volume: SandboxTmpfsVolume): string {
  return `type=volume,source=${volume.name},destination=${volume.destination},rw,noexec,nosuid,nodev,U=true`;
}

function missingVolume(result: CommandResult): boolean {
  return /no such volume|volume .* not found/i.test(text(result.stderr));
}

function settled(result: CommandResult): boolean {
  return !result.timedOut && !result.outputLimitReached;
}

/**
 * Removes a unit's tmpfs volumes once the unit is gone; a volume that is already gone counts as
 * removed. Returns the first failed removal, or undefined when both are gone.
 */
export async function removeSandboxTmpfsVolumes(
  commands: Commands,
  container: string,
): Promise<CommandResult | undefined> {
  for (const { suffix } of SANDBOX_TMPFS_MOUNTS) {
    const removed = await commands.run(
      commands.base(["volume", "remove", `${container}-${suffix}`], {
        timeoutMs: 10_000,
        outputMaxBytes: 4096,
      }),
    );
    if (removed.code !== 0 && !(settled(removed) && missingVolume(removed))) return removed;
  }
  return undefined;
}

/**
 * Creates a unit's tmpfs volumes before the unit itself, replacing any left behind by an earlier
 * unit of the same name so a stale volume never carries old limits into a new unit. Returns the
 * first failed command, or undefined when both volumes exist with the requested limits.
 */
export async function createSandboxTmpfsVolumes(
  commands: Commands,
  container: string,
  limits: Resources,
  extras?: Partial<CommandRequest>,
): Promise<CommandResult | undefined> {
  const volumes = sandboxTmpfsVolumes(container, limits);
  const argvs = volumes.map(tmpfsVolumeCreateArgv);
  const stale = await removeSandboxTmpfsVolumes(commands, container);
  if (stale !== undefined) return stale;
  for (const argv of argvs) {
    const created = await commands.run(
      commands.base(argv, { timeoutMs: 10_000, outputMaxBytes: 4096, ...extras }),
    );
    if (created.code !== 0 || created.timedOut) return created;
  }
  return undefined;
}
