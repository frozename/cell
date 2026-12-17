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

function diagnosticOption(value: string | undefined): string {
  if (value === undefined) return "missing";
  const bounded = value.slice(0, 160);
  return bounded.includes("/") ? "[path-containing value]" : bounded;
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
  if (config.Tmpfs === undefined) return "probe mount check: HostConfig.Tmpfs is missing";
  if (mounts === undefined) return "probe mount check: Mounts is missing";
  const expectedTmpfs = { "/tmp": "1777", "/home/sandbox": "0700" };
  const expectedMounts: readonly Required<ProbeMount>[] = binds.map(
    ({ source, destination, rw }) => ({
      Type: "bind",
      Source: source,
      Destination: destination,
      RW: rw,
      Options: ["nosuid", "nodev"],
    }),
  );
  if (config.Binds.length !== binds.length)
    return `probe mount check: observed ${String(config.Binds.length)} binds; observed ${mounts.map(formatMount).join("; ").slice(0, 1200)}; expected ${expectedMounts.map(formatMount).join("; ").slice(0, 1200)}`;
  for (const [destination, mode] of Object.entries(expectedTmpfs)) {
    const observed = config.Tmpfs[destination];
    const options = observed?.split(",") ?? [];
    const required = ["rw", "noexec", "nosuid", "nodev", `mode=${mode}`, "uid=1000", "gid=1000"];
    if (observed === undefined || required.some((option) => !options.includes(option)))
      return `probe tmpfs check for ${destination}: observed ${diagnosticOption(observed)}, expected rw,noexec,nosuid,nodev,mode=${mode},uid=1000,gid=1000`;
  }
  if (Object.keys(config.Tmpfs).length !== 2)
    return `probe tmpfs check: observed ${String(Object.keys(config.Tmpfs).length)} entries, expected 2`;
  return probeMountEntriesReason(mounts, expectedMounts);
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

export function sandboxHardeningArgs(args: {
  readonly entrypoint: string;
  readonly limits: Resources;
  readonly cgroupParent?: string | undefined;
}): string[] {
  // The tmpfs mounts go through --tmpfs <dst>:<options>, whose options Podman passes to the
  // kernel tmpfs mount as given: size= in bytes and nr_inodes= in inode counts. Podman 4.9's
  // --mount type=tmpfs rejects any inode option (tmpfs-nr_inodes is an invalid mount option
  // there), so the --mount form cannot carry the inode cap. uid=1000,gid=1000 are the exec user's
  // IDs, which is exactly what U=true resolved to on a tmpfs mount. The disk budget splits across
  // the two mounts, /tmp taking the floor of the split and /home/sandbox the remainder; each half
  // is rounded up to a page multiple because the kernel rounds size= up to whole pages and
  // reports the rounded-up value back. An omitted diskGiB or inodes keeps the default size or
  // inode count.
  const disk =
    args.limits.diskGiB === undefined
      ? undefined
      : tmpfsMountSizes(diskGiBToBytes(args.limits.diskGiB), TMPFS_PAGE_ALIGN_BYTES);
  const inodes = args.limits.inodes === undefined ? undefined : tmpfsMountSizes(args.limits.inodes);
  const tmpfsMount = (destination: "/tmp" | "/home/sandbox"): string => {
    const isTmp = destination === "/tmp";
    const bytes = isTmp ? disk?.tmp : disk?.home;
    const entries = isTmp ? inodes?.tmp : inodes?.home;
    if (entries !== undefined && (!Number.isSafeInteger(entries) || entries < 1))
      throw new Error("invalid tmpfs inode limit");
    const mode = isTmp ? "1777" : "0700";
    return `${destination}:rw,noexec,nosuid,nodev,mode=${mode},uid=1000,gid=1000${bytes === undefined ? "" : `,size=${String(bytes)}`}${entries === undefined ? "" : `,nr_inodes=${String(entries)}`}`;
  };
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
    "--tmpfs",
    tmpfsMount("/tmp"),
    "--tmpfs",
    tmpfsMount("/home/sandbox"),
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
