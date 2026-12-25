import { readFile } from "node:fs/promises";

/**
 * The fake podman calls of a log, each as its argv after the two storage options. Every call
 * the backend makes starts with `--root`, which no later argument of a call equals.
 */
export async function fakeCalls(log: string): Promise<string[][]> {
  const lines = (await readFile(log, "utf8")).split("\n");
  const starts = lines.flatMap((line, index) => (line === "--root" ? [index] : []));
  return starts.map((start, index) => lines.slice(start + 4, starts[index + 1] ?? -1));
}

/** The lease unit create argv the podman-wired lifecycle produced before any engine option. */
export function goldenLeaseCreate(args: {
  readonly unit: string;
  readonly image: string;
  readonly workspace: string;
  readonly dependencies: string;
}): string[] {
  return [
    "create",
    "--name",
    args.unit,
    "--network=none",
    "--pull=never",
    "--image-volume=ignore",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--read-only-tmpfs=false",
    "--entrypoint",
    '["sleep","infinity"]',
    "--init",
    "--mount",
    `type=volume,source=${args.unit}-tmp,destination=/tmp,rw,noexec,nosuid,nodev,U=true`,
    "--mount",
    `type=volume,source=${args.unit}-home,destination=/home/sandbox,rw,noexec,nosuid,nodev,U=true`,
    "--env",
    "HOME=/home/sandbox",
    "--pids-limit",
    "64",
    "--memory",
    "4g",
    "--cpus",
    "2",
    "--userns=auto",
    "--user=1000:1000",
    "--volume",
    `${args.workspace}:/workspace:U,nosuid,nodev`,
    "--volume",
    `${args.dependencies}:/workspace/node_modules:ro,nosuid,nodev`,
    "--workdir",
    "/workspace",
    "--",
    args.image,
  ];
}
