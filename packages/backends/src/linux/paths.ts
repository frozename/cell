import type { Resources } from "@cell/contract";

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
    "sleep",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=1777",
    "--tmpfs",
    "/home/sandbox:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700",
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
  argv.push("--workdir", "/workspace", "--", args.image, "sleep", "infinity");
  return argv;
}
