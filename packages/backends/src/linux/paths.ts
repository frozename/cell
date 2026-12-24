import { SANDBOX_TMPFS_MOUNTS } from "./tmpfs-volumes.js";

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
  // The sandbox tmpfs mounts are tmpfs volumes, so Podman lists them as volume mounts and as Binds
  // entries, and a plain --tmpfs entry means a runner path without the inode cap. That each
  // volume really is a bounded tmpfs is checked inside the unit, with mountinfo and df.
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
    const required = ["noexec", "nosuid", "nodev"];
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
