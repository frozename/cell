import type { Resources } from "@cell/contract";

import { isAbsolute } from "node:path";

import { diskGiBToBytes, TMPFS_PAGE_ALIGN_BYTES, tmpfsMountSizes } from "./disk-quota.js";

interface ProbeMount {
  readonly Type?: string;
  readonly Source?: string;
  readonly Destination?: string;
  readonly RW?: boolean;
  readonly Options?: readonly string[];
}

interface ProbeMountInspection {
  readonly Mounts?: readonly ProbeMount[];
  readonly HostConfig?: {
    readonly Binds?: readonly string[];
    readonly Tmpfs?: Readonly<Record<string, string>>;
  };
}

function probeMountEntriesReason(
  mounts: readonly ProbeMount[],
  expectedMounts: readonly Required<ProbeMount>[],
): string | undefined {
  const observed = mounts.map(formatMount).join("; ").slice(0, 1200);
  const expectedDetails = expectedMounts.map(formatMount).join("; ").slice(0, 1200);
  for (const expected of expectedMounts) {
    const present = mounts.some(
      (mount) =>
        mount.Type === expected.Type &&
        mount.Source === expected.Source &&
        mount.Destination === expected.Destination &&
        mount.RW === expected.RW &&
        expected.Options.every((option) => mount.Options?.includes(option) === true),
    );
    if (!present)
      return `probe mount check: expected bind is absent (observed ${observed}; expected ${expectedDetails})`;
  }
  if (mounts.length !== expectedMounts.length)
    return `probe mount check: observed ${observed}; expected ${expectedDetails}`;
  return undefined;
}

function formatMount(mount: ProbeMount): string {
  const source = (mount.Source ?? "missing").slice(0, 160);
  const destination = (mount.Destination ?? "missing").slice(0, 160);
  const options = (mount.Options ?? []).slice(0, 12).map((option) => option.slice(0, 40));
  return `{Type:${(mount.Type ?? "missing").slice(0, 16)},Source:${source},Destination:${destination},RW:${String(mount.RW)},Options:[${options.join(",")}]}`;
}

export function probeMountsReason(
  value: ProbeMountInspection | undefined,
  workspaceRealpath: string,
  dependenciesRealpath: string,
): string | undefined {
  return leaseMountsReason(value, [
    { source: workspaceRealpath, destination: "/workspace", rw: true },
    { source: dependenciesRealpath, destination: "/workspace/node_modules", rw: false },
  ]);
}

export function leaseMountsReason(
  value: ProbeMountInspection | undefined,
  binds: readonly { source: string; destination: string; rw: boolean }[],
): string | undefined {
  const config = value?.HostConfig;
  const mounts = value?.Mounts;
  if (config?.Binds === undefined) return "probe mount check: HostConfig.Binds is missing";
  if (mounts === undefined) return "probe mount check: Mounts is missing";
  // The sandbox tmpfs mounts are tmpfs-backed volumes, so Podman lists them as volume mounts and
  // as Binds entries, and a plain --tmpfs entry means a runner path without the inode cap.
  const tmpfsEntries = Object.keys(config.Tmpfs ?? {}).length;
  if (tmpfsEntries !== 0)
    return `probe tmpfs check: observed ${String(tmpfsEntries)} plain tmpfs entries, expected the two tmpfs volumes`;
  const expectedMounts: readonly Required<ProbeMount>[] = binds.map(
    ({ source, destination, rw }) => ({
      Type: "bind",
      Source: source,
      Destination: destination,
      RW: rw,
      Options: ["nosuid", "nodev"],
    }),
  );
  const expectedBinds = binds.length + SANDBOX_TMPFS_MOUNTS.length;
  if (config.Binds.length !== expectedBinds)
    return `probe mount check: observed ${String(config.Binds.length)} binds, expected ${String(expectedBinds)}; observed ${mounts.map(formatMount).join("; ").slice(0, 1200)}; expected ${expectedMounts.map(formatMount).join("; ").slice(0, 1200)}`;
  const volumes = mounts.filter((mount) => mount.Type === "volume");
  for (const { destination } of SANDBOX_TMPFS_MOUNTS) {
    const volume = volumes.find((mount) => mount.Destination === destination);
    const required = ["noexec", "nosuid", "nodev", "volume-opt=type=tmpfs"];
    if (volume?.RW !== true || required.some((option) => volume.Options?.includes(option) !== true))
      return `probe tmpfs check for ${destination}: observed ${volume === undefined ? "missing" : formatMount({ ...volume, Source: "[volume]" })}, expected a writable tmpfs volume with noexec,nosuid,nodev`;
  }
  if (volumes.length !== SANDBOX_TMPFS_MOUNTS.length)
    return `probe tmpfs check: observed ${String(volumes.length)} volume mounts, expected ${String(SANDBOX_TMPFS_MOUNTS.length)}`;
  return probeMountEntriesReason(
    mounts.filter((mount) => mount.Type !== "volume"),
    expectedMounts,
  );
}

export function containerCwd(cwd: string): string {
  if (cwd === ".") return "/workspace";
  if (
    cwd.startsWith("/") ||
    cwd.includes("\\") ||
    cwd.split("/").some((part) => part === ".." || part === "" || part === ".")
  ) {
    throw new Error("invalid workspace cwd");
  }
  return `/workspace/${cwd}`;
}

export interface DependencyBindSources {
  readonly root: string;
  readonly members: readonly { path: string; source: string }[];
}

export function dependencyPath(path: string): boolean {
  return (
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function dependencyMemberPath(path: string): boolean {
  return dependencyPath(path) && !path.includes(":") && !path.includes(",");
}

function dependencyVolume(source: string, destination: string): string[] {
  if (!isAbsolute(source) || !dependencyMemberPath(source.slice(1)))
    throw new Error("unsafe dependency bind source");
  return ["--volume", `${source}:${destination}:ro,nosuid,nodev`];
}

function dependencyBindArgs(views: DependencyBindSources): string[] {
  const volumes = dependencyVolume(views.root, "/workspace/node_modules");
  for (const { path, source } of views.members) {
    if (!dependencyMemberPath(path)) throw new Error("unsafe dependency member path");
    volumes.push(...dependencyVolume(source, `/workspace/${path}/node_modules`));
  }
  return volumes;
}

/** The sandbox's two size- and inode-bounded mounts and the mode each one's root carries. */
export const SANDBOX_TMPFS_MOUNTS = [
  { destination: "/tmp", mode: "1777" },
  { destination: "/home/sandbox", mode: "0700" },
] as const;

/**
 * The --mount value for one sandbox tmpfs mount. Podman's --mount type=tmpfs and --tmpfs both
 * run their options through an allowlist that has no inode option (Podman 4.9.3 has no uid= or
 * gid= there either), so neither can carry the inode cap. The mount is therefore an anonymous
 * local-driver volume of type tmpfs: Podman hands the volume's o= options to mount(8) as given,
 * so size= and nr_inodes= reach the kernel tmpfs mount. The volume is created with the unit and
 * removed with it (every unit removal passes --volumes), and Podman remounts it empty whenever
 * the unit starts, so a restart clears it like a plain tmpfs. U=true chowns the volume root to
 * the exec user on every start; noexec, nosuid and nodev apply both to the tmpfs and to the bind
 * into the unit. The o= value holds commas, so it is a double-quoted CSV field, which is how
 * Podman reads --mount values.
 */
export function sandboxTmpfsMount(args: {
  readonly destination: string;
  readonly mode: string;
  readonly bytes?: number | undefined;
  readonly inodes?: number | undefined;
}): string {
  // size=0 and nr_inodes=0 both mean "no limit" to tmpfs, so a split that rounds to zero refuses
  // the unit instead of mounting it unbounded.
  if (args.bytes !== undefined && (!Number.isSafeInteger(args.bytes) || args.bytes < 1))
    throw new Error("invalid tmpfs size limit");
  if (args.inodes !== undefined && (!Number.isSafeInteger(args.inodes) || args.inodes < 1))
    throw new Error("invalid tmpfs inode limit");
  const options = [
    `mode=${args.mode}`,
    "noexec",
    "nosuid",
    "nodev",
    ...(args.bytes === undefined ? [] : [`size=${String(args.bytes)}`]),
    ...(args.inodes === undefined ? [] : [`nr_inodes=${String(args.inodes)}`]),
  ];
  return [
    "type=volume",
    `destination=${args.destination}`,
    "volume-opt=type=tmpfs",
    "volume-opt=device=tmpfs",
    `"volume-opt=o=${options.join(",")}"`,
    "rw",
    "noexec",
    "nosuid",
    "nodev",
    "U=true",
  ].join(",");
}

export function sandboxHardeningArgs(args: {
  readonly entrypoint: string;
  readonly limits: Resources;
  readonly cgroupParent?: string | undefined;
}): string[] {
  // The disk budget splits across the two mounts, /tmp taking the floor of the split and
  // /home/sandbox the remainder; each half is rounded up to a page multiple because the kernel
  // rounds size= up to whole pages and reports the rounded-up value back. The inode budget splits
  // the same way, unrounded. An omitted diskGiB or inodes keeps tmpfs's default size or inode
  // count.
  const disk =
    args.limits.diskGiB === undefined
      ? undefined
      : tmpfsMountSizes(diskGiBToBytes(args.limits.diskGiB), TMPFS_PAGE_ALIGN_BYTES);
  const inodes = args.limits.inodes === undefined ? undefined : tmpfsMountSizes(args.limits.inodes);
  const tmpfsMounts = SANDBOX_TMPFS_MOUNTS.flatMap(({ destination, mode }) => {
    const isTmp = destination === "/tmp";
    return [
      "--mount",
      sandboxTmpfsMount({
        destination,
        mode,
        bytes: isTmp ? disk?.tmp : disk?.home,
        inodes: isTmp ? inodes?.tmp : inodes?.home,
      }),
    ];
  });
  return [
    "--network=none",
    "--pull=never",
    "--image-volume=ignore",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--entrypoint",
    args.entrypoint,
    "--init",
    ...tmpfsMounts,
    "--env",
    "HOME=/home/sandbox",
    "--pids-limit",
    String(args.limits.pids),
    "--memory",
    `${String(args.limits.memGiB)}g`,
    "--cpus",
    String(args.limits.cpuPct / 100),
    "--userns=auto",
    "--user=1000:1000",
    ...(args.cgroupParent === undefined ? [] : ["--cgroup-parent", args.cgroupParent]),
  ];
}

export function podmanCreateArgv(args: {
  readonly container: string;
  readonly image: string;
  readonly workspace: string;
  readonly limits: Resources;
  readonly dependencies?: string;
  readonly dependencyViews?: DependencyBindSources;
  readonly cgroupParent?: string | undefined;
}): string[] {
  const argv = [
    "create",
    "--name",
    args.container,
    ...sandboxHardeningArgs({ ...args, entrypoint: '["sleep","infinity"]' }),
    "--volume",
    // The confined workspace is node-owned; cleanup must remove U-chowned files through podman unshare.
    `${args.workspace}:/workspace:U,nosuid,nodev`,
  ];
  if (args.dependencyViews !== undefined) argv.push(...dependencyBindArgs(args.dependencyViews));
  else if (args.dependencies !== undefined)
    argv.push("--volume", `${args.dependencies}:/workspace/node_modules:ro,nosuid,nodev`);
  argv.push("--workdir", "/workspace", "--", args.image);
  return argv;
}
