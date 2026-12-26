import type { Resources } from "@cell/contract";

import type { CommandRequest, CommandResult, ExitProvenCommandResult } from "./process.js";

import { provesAbsence } from "./absence.js";
import { diskGiBToBytes, TMPFS_PAGE_ALIGN_BYTES, tmpfsMountSizes } from "./disk-quota.js";
import { lineHas } from "./engine-message.js";
import { FETCH_UNIT_PREFIX } from "./fetch-argv.js";
import { runCommandWithExitProof } from "./process.js";
import { isSafeId, LEASE_UNIT_PREFIX, PROBE_UNIT_PREFIX, text } from "./validation.js";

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
  const message = text(result.stderr);
  return /no such volume/i.test(message) || lineHas(message, /volume /i, / not found/i);
}

function settled(result: CommandResult): boolean {
  return !result.timedOut && !result.outputLimitReached;
}

function alreadyExists(result: CommandResult): boolean {
  return settled(result) && /already exists/i.test(text(result.stderr));
}

/**
 * Whether a failed removal's volume is proven gone. The removal's message only decides that
 * absence is worth checking; `podman volume exists` is the proof, and it changes nothing, so an
 * answer that never comes leaves the removal as failed as it was.
 */
async function provenMissing(
  commands: Commands,
  name: string,
  removed: CommandResult,
): Promise<boolean> {
  if (!settled(removed) || !missingVolume(removed)) return false;
  try {
    return provesAbsence(
      await commands.run(
        commands.base(["volume", "exists", name], { timeoutMs: 10_000, outputMaxBytes: 4096 }),
      ),
    );
  } catch {
    return false;
  }
}

/** Removes one volume; returns the failed removal, or undefined once the volume is gone. */
async function removeVolume(commands: Commands, name: string): Promise<CommandResult | undefined> {
  const removed = await commands.run(
    commands.base(["volume", "remove", name], { timeoutMs: 10_000, outputMaxBytes: 4096 }),
  );
  if (removed.code === 0) return undefined;
  return (await provenMissing(commands, name, removed)) ? undefined : removed;
}

/** Removes one fetch volume; a timed-out child must prove its exit before the name is reused. */
async function removeVolumeWithExitProof(
  commands: Commands,
  name: string,
): Promise<ExitProvenCommandResult | undefined> {
  const removed = await runCommandWithExitProof(
    commands.run,
    commands.base(["volume", "remove", name], { timeoutMs: 10_000, outputMaxBytes: 4096 }),
  );
  if (!removed.exitProven) return removed;
  if (removed.code === 0 && settled(removed)) return undefined;
  return (await provenMissing(commands, name, removed)) ? undefined : removed;
}

/**
 * Removes a unit's tmpfs volumes once the unit is gone; a volume Podman confirms is already gone
 * counts as removed. Both go in one podman volume remove; only when that fails is each removed on its own,
 * to tell a volume that is already gone from one that survives. Returns the first failed
 * removal, or undefined when both are gone.
 */
export async function removeSandboxTmpfsVolumes(
  commands: Commands,
  container: string,
): Promise<CommandResult | undefined> {
  const names = SANDBOX_TMPFS_MOUNTS.map(({ suffix }) => `${container}-${suffix}`);
  const both = await commands.run(
    commands.base(["volume", "remove", ...names], { timeoutMs: 10_000, outputMaxBytes: 4096 }),
  );
  if (both.code === 0 && settled(both)) return undefined;
  for (const name of names) {
    const failed = await removeVolume(commands, name);
    if (failed !== undefined) return failed;
  }
  return undefined;
}

/** The fetch-unit removal policy: never run a second removal while an earlier child is unproven. */
export async function removeFetchSandboxTmpfsVolumes(
  commands: Commands,
  container: string,
): Promise<ExitProvenCommandResult | undefined> {
  const names = SANDBOX_TMPFS_MOUNTS.map(({ suffix }) => `${container}-${suffix}`);
  const both = await runCommandWithExitProof(
    commands.run,
    commands.base(["volume", "remove", ...names], { timeoutMs: 10_000, outputMaxBytes: 4096 }),
  );
  if (!both.exitProven) return both;
  if (both.code === 0 && settled(both)) return undefined;
  for (const name of names) {
    const failed = await removeVolumeWithExitProof(commands, name);
    if (failed !== undefined) return failed;
  }
  return undefined;
}

type VolumeRemover = (commands: Commands, name: string) => Promise<CommandResult | undefined>;

export interface FetchVolumeCreateFailure {
  readonly result: CommandResult;
  readonly source: "create" | "removal";
}

/**
 * Creates a unit's tmpfs volumes before the unit itself. A volume left behind by an earlier unit
 * of the same name makes its create fail as already existing; that volume is removed and created
 * again, so a stale volume never carries old limits into a new unit, and a unit with no stale
 * volumes pays for no removal. Returns the first failed command, or undefined when both volumes
 * exist with the requested limits.
 */
export async function createSandboxTmpfsVolumes(
  commands: Commands,
  container: string,
  limits: Resources,
  extras?: Partial<CommandRequest>,
): Promise<CommandResult | undefined> {
  return (
    await createSandboxTmpfsVolumesWithRemover(commands, container, limits, extras, removeVolume)
  )?.result;
}

/**
 * The fetch-unit create policy. Its rollback removals can race the next fill of the same lease, so
 * every unproven rollback child is reported to the lifecycle instead of only logged.
 */
export function createFetchSandboxTmpfsVolumes(
  commands: Commands,
  container: string,
  limits: Resources,
  extras: Partial<CommandRequest> | undefined,
  trackRemovalExit: (exit: Promise<number> | undefined) => void,
): Promise<FetchVolumeCreateFailure | undefined> {
  const remove = async (
    removalCommands: Commands,
    name: string,
  ): Promise<CommandResult | undefined> => {
    try {
      const failed = await removeVolumeWithExitProof(removalCommands, name);
      if (failed !== undefined && !failed.exitProven) trackRemovalExit(failed.exit);
      return failed;
    } catch (error) {
      trackRemovalExit(undefined);
      throw error;
    }
  };
  return createSandboxTmpfsVolumesWithRemover(commands, container, limits, extras, remove);
}

async function createSandboxTmpfsVolumesWithRemover(
  commands: Commands,
  container: string,
  limits: Resources,
  extras: Partial<CommandRequest> | undefined,
  remove: VolumeRemover,
): Promise<FetchVolumeCreateFailure | undefined> {
  const volumes = sandboxTmpfsVolumes(container, limits);
  const argvs = volumes.map(tmpfsVolumeCreateArgv);
  const created: string[] = [];
  const create = (argv: readonly string[]): Promise<CommandResult> =>
    commands.run(commands.base(argv, { timeoutMs: 10_000, outputMaxBytes: 4096, ...extras }));
  for (const [index, argv] of argvs.entries()) {
    const name = volumes[index]?.name ?? "";
    let result = await create(argv);
    if (result.code !== 0 && alreadyExists(result)) {
      const stale = await remove(commands, name);
      if (stale !== undefined) {
        await removeCreatedVolumes(commands, created, remove);
        return { result: stale, source: "removal" };
      }
      result = await create(argv);
    }
    if (result.code !== 0 || result.timedOut) {
      // Remove only the volumes this call created: a failed create may have lost a race for the
      // name, and that volume belongs to whoever won it.
      await removeCreatedVolumes(commands, created, remove);
      return { result, source: "create" };
    }
    created.push(name);
  }
  return undefined;
}

async function removeCreatedVolumes(
  commands: Commands,
  names: readonly string[],
  remove: VolumeRemover,
): Promise<void> {
  for (const name of names) {
    try {
      if ((await remove(commands, name)) !== undefined)
        console.error(`unproven tmpfs volume removal after a failed create: ${name}`);
    } catch {
      console.error(`unproven tmpfs volume removal after a failed create: ${name}`);
    }
  }
}

/**
 * The unit a sandbox tmpfs volume belongs to, or undefined when the name is not one the backend
 * creates: `cell-<id>-tmp` and `cell-<id>-home` for lease units, `cell.probe-<id>-tmp` and
 * `cell.probe-<id>-home` for probe units, and `cell.fetch-<id>-tmp` and `cell.fetch-<id>-home`
 * for dependency fetch units.
 */
export function sandboxVolumeUnit(volume: string): string | undefined {
  for (const { suffix } of SANDBOX_TMPFS_MOUNTS) {
    if (!volume.endsWith(`-${suffix}`)) continue;
    const unit = volume.slice(0, -(suffix.length + 1));
    for (const prefix of [LEASE_UNIT_PREFIX, FETCH_UNIT_PREFIX, PROBE_UNIT_PREFIX]) {
      if (unit.startsWith(prefix) && isSafeId(unit.slice(prefix.length))) return unit;
    }
  }
  return undefined;
}

export interface VolumeSweepResult {
  readonly removed: readonly string[];
  readonly failed: readonly string[];
}

export type OrphanVolumeRemoval = "removed" | "failed" | "skipped";
export type OrphanVolumeRemover = (
  name: string,
  unit: string,
  remove: () => Promise<CommandResult | undefined>,
) => Promise<OrphanVolumeRemoval>;

async function removeSweepVolume(
  _name: string,
  _unit: string,
  remove: () => Promise<CommandResult | undefined>,
): Promise<OrphanVolumeRemoval> {
  return (await remove()) === undefined ? "removed" : "failed";
}

/**
 * Removes sandbox tmpfs volumes no container uses: a unit create that failed after its volumes,
 * or a removal interrupted between the unit and its volumes, leaves them behind. Podman lists a
 * volume as dangling only while no container, running or not, references it. `inUse` names units
 * this process is creating or holds, whose volumes exist for a moment before their container and
 * must not be swept. A listing failure throws; a removal that cannot be proven is reported in
 * `failed` and left for the next sweep.
 */
export async function sweepOrphanSandboxVolumes(
  commands: Commands,
  inUse: (unit: string) => boolean,
  removeOrphan: OrphanVolumeRemover = removeSweepVolume,
): Promise<VolumeSweepResult> {
  const listed = await commands.run(
    commands.base(["volume", "ls", "--filter", "dangling=true", "--format", "{{.Name}}"], {
      timeoutMs: 10_000,
      outputMaxBytes: 1_048_576,
    }),
  );
  if (listed.code !== 0 || !settled(listed)) throw new Error("tmpfs volume sweep listing failed");
  const removed: string[] = [];
  const failed: string[] = [];
  for (const name of text(listed.stdout).split(/\r?\n/u)) {
    const trimmed = name.trim();
    const unit = sandboxVolumeUnit(trimmed);
    if (unit === undefined || inUse(unit)) continue;
    const outcome = await removeOrphan(trimmed, unit, () =>
      unit.startsWith(FETCH_UNIT_PREFIX)
        ? removeVolumeWithExitProof(commands, trimmed)
        : removeVolume(commands, trimmed),
    );
    if (outcome === "removed") removed.push(trimmed);
    if (outcome === "failed") failed.push(trimmed);
  }
  return { removed, failed };
}
