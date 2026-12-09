import type { Resources } from "@cell/contract";

interface ProbeMount {
  readonly Type?: string;
  readonly Source?: string;
  readonly Destination?: string;
  readonly RW?: boolean;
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
  if (mounts.length !== expectedMounts.length)
    return `probe mount check: observed ${String(mounts.length)} mounts, expected ${String(expectedMounts.length)}`;
  for (const expected of expectedMounts) {
    const present = mounts.some(
      (mount) =>
        mount.Type === expected.Type &&
        mount.Source === expected.Source &&
        mount.Destination === expected.Destination &&
        mount.RW === expected.RW,
    );
    if (!present)
      return `probe mount check for ${expected.Destination}: expected ${expected.Type} with read-write=${String(expected.RW)}`;
  }
  return undefined;
}

export function probeMountsReason(
  value: ProbeMountInspection | undefined,
  workspace: string,
  dependencies: string,
): string | undefined {
  const config = value?.HostConfig;
  const mounts = value?.Mounts;
  if (config?.Binds === undefined) return "probe mount check: HostConfig.Binds is missing";
  if (config.Tmpfs === undefined) return "probe mount check: HostConfig.Tmpfs is missing";
  if (mounts === undefined) return "probe mount check: Mounts is missing";
  const expectedBinds = [
    `${workspace}:/workspace:U,nosuid,nodev`,
    `${dependencies}:/workspace/node_modules:ro,nosuid,nodev`,
  ];
  const expectedTmpfs = {
    "/tmp": "rw,noexec,nosuid,nodev,tmpfs-mode=1777,U=true",
    "/home/sandbox": "rw,noexec,nosuid,nodev,tmpfs-mode=0700,U=true",
  };
  const expectedMounts: readonly Required<ProbeMount>[] = [
    { Type: "bind", Source: workspace, Destination: "/workspace", RW: true },
    { Type: "bind", Source: dependencies, Destination: "/workspace/node_modules", RW: false },
    { Type: "tmpfs", Source: "tmpfs", Destination: "/tmp", RW: true },
    { Type: "tmpfs", Source: "tmpfs", Destination: "/home/sandbox", RW: true },
  ];
  for (const bind of expectedBinds) {
    if (!config.Binds.includes(bind))
      return `probe mount check: expected bind is absent (observed ${String(config.Binds.length)}, expected 2)`;
  }
  if (config.Binds.length !== expectedBinds.length)
    return `probe mount check: observed ${String(config.Binds.length)} binds, expected ${String(expectedBinds.length)}`;
  for (const [destination, options] of Object.entries(expectedTmpfs)) {
    const observed = config.Tmpfs[destination];
    if (observed?.split(",").sort().join(",") !== options.split(",").sort().join(","))
      return `probe tmpfs check for ${destination}: observed ${diagnosticOption(observed)}, expected ${options}`;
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
    "--volume",
    // The confined workspace is node-owned; cleanup must remove U-chowned files through podman unshare.
    `${args.workspace}:/workspace:U,nosuid,nodev`,
  ];
  if (args.dependencies !== undefined)
    argv.push("--volume", `${args.dependencies}:/workspace/node_modules:ro,nosuid,nodev`);
  argv.push("--workdir", "/workspace", "--", args.image);
  return argv;
}
