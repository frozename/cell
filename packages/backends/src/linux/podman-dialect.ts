import type { Resources } from "@cell/contract";

import { isAbsolute } from "node:path";

import type { CommandResult } from "./process.js";
import type { RuntimeDialect, UnitCreateSpec, UnitStep } from "./runtime-dialect.js";

import { type DependencyBindSources, dependencyMemberPath } from "./paths.js";
import { podmanFailure } from "./process.js";
import { sandboxTmpfsMount, sandboxTmpfsVolumes, tmpfsVolumeCreateArgv } from "./tmpfs-volumes.js";
import { text } from "./validation.js";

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
  readonly container: string;
  readonly entrypoint: string;
  readonly limits: Resources;
  readonly cgroupParent?: string | undefined;
}): string[] {
  // Building each volume's create argv refuses a zero size or inode split here too, so no unit
  // argv exists for limits its volumes would mount unbounded.
  const tmpfsMounts = sandboxTmpfsVolumes(args.container, args.limits).flatMap((volume) => {
    tmpfsVolumeCreateArgv(volume);
    return ["--mount", sandboxTmpfsMount(volume)];
  });
  return [
    "--network=none",
    "--pull=never",
    "--image-volume=ignore",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    // Podman's read-only tmpfs mounts on /tmp, /var/tmp and /run skip a destination that already
    // has a tmpfs or bind mount but not a volume, so with it on, an unbounded tmpfs would cover the
    // /tmp volume. Off, /var/tmp and /run stay part of the read-only root filesystem, and the two
    // bounded volumes are the unit's only writable scratch space.
    "--read-only-tmpfs=false",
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

export function podmanCreateArgv(args: UnitCreateSpec): string[] {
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

const FAILURE_OPERATIONS: Readonly<Record<UnitStep, string>> = {
  create: "Podman create isolation unit",
  "create-volumes": "Podman create isolation unit tmpfs volumes",
  "volume-removal": "Podman unit tmpfs volume removal",
  start: "Podman start isolation unit",
  "restart-stop": "Podman stop for lease reaping",
  "restart-start": "Podman start for lease reaping",
  remove: "Podman unit removal",
  "probe-create": "Podman create probe unit",
  "probe-create-volumes": "Podman create probe tmpfs volumes",
  "probe-volume-removal": "Podman probe tmpfs volume removal",
  "probe-start": "Podman start probe unit",
};

/** The lease unit lifecycle as rootless Podman runs it. */
export class PodmanDialect implements RuntimeDialect {
  prepare(): Promise<void> {
    return Promise.resolve();
  }

  createArgv(spec: UnitCreateSpec): string[] {
    return podmanCreateArgv(spec);
  }

  startArgv(container: string): string[] {
    return ["start", container];
  }

  restartArgv(container: string): {
    readonly stop: readonly string[];
    readonly start: readonly string[];
  } {
    return { stop: ["stop", "--time", "0", container], start: this.startArgv(container) };
  }

  removeArgv(container: string): string[] {
    return ["rm", "--force", "--volumes", "--time", "0", container];
  }

  nameConflict(step: "create" | "create-volumes", result: CommandResult): boolean {
    const pattern = step === "create" ? /already exists|name .* in use/i : /in use|being used/i;
    return pattern.test(text(result.stderr));
  }

  removed(result: CommandResult): boolean {
    if (result.timedOut) return false;
    if (result.code === 0) return true;
    return (
      !result.outputLimitReached &&
      /no such container|container .* not found/i.test(text(result.stderr))
    );
  }

  failure(step: UnitStep, result?: CommandResult): Error {
    const operation = FAILURE_OPERATIONS[step];
    return result === undefined
      ? new Error(`${operation} failed`)
      : podmanFailure(operation, result);
  }

  unitProblem(): string | undefined {
    return undefined;
  }

  probed(): void {
    // Nothing depends on the probe yet.
  }
}

export const podmanDialect: RuntimeDialect = new PodmanDialect();
