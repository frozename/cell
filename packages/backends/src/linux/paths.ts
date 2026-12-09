import type { Resources } from "@cell/contract";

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
  const config = value?.HostConfig;
  const mounts = value?.Mounts;
  if (config?.Binds === undefined) return "probe mount check: HostConfig.Binds is missing";
  if (config.Tmpfs === undefined) return "probe mount check: HostConfig.Tmpfs is missing";
  if (mounts === undefined) return "probe mount check: Mounts is missing";
  const expectedTmpfs = {
    "/tmp": "1777",
    "/home/sandbox": "0700",
  };
  const expectedMounts: readonly Required<ProbeMount>[] = [
    {
      Type: "bind",
      Source: workspaceRealpath,
      Destination: "/workspace",
      RW: true,
      Options: ["nosuid", "nodev"],
    },
    {
      Type: "bind",
      Source: dependenciesRealpath,
      Destination: "/workspace/node_modules",
      // Podman reports read-only binds as RW:false; it does not list "ro" in Options.
      RW: false,
      Options: ["nosuid", "nodev"],
    },
    // tmpfs mounts are not listed in Mounts; they are checked through HostConfig.Tmpfs below.
  ];
  if (config.Binds.length !== 2)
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

export function podmanCreateArgv(args: {
  readonly container: string;
  readonly image: string;
  readonly workspace: string;
  readonly limits: Resources;
  readonly dependencies?: string;
  readonly cgroupParent?: string | undefined;
}): string[] {
  const argv = [
    "create",
    "--name",
    args.container,
    "--network=none",
    "--pull=never",
    "--image-volume=ignore",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--entrypoint",
    '["sleep","infinity"]',
    "--init",
    "--mount",
    "type=tmpfs,dst=/tmp,tmpfs-mode=1777,U=true,noexec,nosuid,nodev",
    "--mount",
    "type=tmpfs,dst=/home/sandbox,tmpfs-mode=0700,U=true,noexec,nosuid,nodev",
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
    "--volume",
    // The confined workspace is node-owned; cleanup must remove U-chowned files through podman unshare.
    `${args.workspace}:/workspace:U,nosuid,nodev`,
  ];
  if (args.dependencies !== undefined)
    argv.push("--volume", `${args.dependencies}:/workspace/node_modules:ro,nosuid,nodev`);
  argv.push("--workdir", "/workspace", "--", args.image);
  return argv;
}
