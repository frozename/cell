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

export function probeMountsMatch(
  value: ProbeMountInspection | undefined,
  workspace: string,
  dependencies: string,
): boolean {
  const config = value?.HostConfig;
  const mounts = value?.Mounts;
  if (config?.Binds === undefined || config.Tmpfs === undefined || mounts === undefined)
    return false;
  const expectedBinds = [
    `${workspace}:/workspace:U,nosuid,nodev`,
    `${dependencies}:/workspace/node_modules:ro,nosuid,nodev`,
  ];
  const expectedTmpfs = {
    "/tmp": "rw,noexec,nosuid,nodev,tmpfs-mode=1777,U=true",
    "/home/sandbox": "rw,noexec,nosuid,nodev,tmpfs-mode=0700,U=true",
  };
  const expectedMounts: readonly ProbeMount[] = [
    { Type: "bind", Source: workspace, Destination: "/workspace", RW: true },
    { Type: "bind", Source: dependencies, Destination: "/workspace/node_modules", RW: false },
    { Type: "tmpfs", Source: "tmpfs", Destination: "/tmp", RW: true },
    { Type: "tmpfs", Source: "tmpfs", Destination: "/home/sandbox", RW: true },
  ];
  return (
    expectedBinds.every((bind) => config.Binds?.includes(bind) === true) &&
    config.Binds.length === expectedBinds.length &&
    Object.keys(config.Tmpfs).length === 2 &&
    Object.entries(expectedTmpfs).every(
      ([destination, options]) =>
        config.Tmpfs?.[destination]?.split(",").sort().join(",") ===
        options.split(",").sort().join(","),
    ) &&
    mounts.length === expectedMounts.length &&
    expectedMounts.every((expected) =>
      mounts.some(
        (mount) =>
          mount.Type === expected.Type &&
          (expected.Source === undefined || mount.Source === expected.Source) &&
          mount.Destination === expected.Destination &&
          mount.RW === expected.RW,
      ),
    )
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
