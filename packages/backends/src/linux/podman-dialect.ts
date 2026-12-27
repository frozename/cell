import type { Resources } from "@cell/contract";

import { isAbsolute } from "node:path";

import type { CommandResult } from "./process.js";
import type {
  RuntimeDialect,
  UnitCreateSpec,
  UnitObservation,
  UnitStep,
} from "./runtime-dialect.js";
import type { LinuxBackendOptions, OciRuntime } from "./types.js";

import { provesAbsence } from "./absence.js";
import { BackendConfigError } from "./backend-config-error.js";
import { lineHas } from "./engine-message.js";
import { type DependencyBindSources, dependencyMemberPath } from "./paths.js";
import { podmanFailure } from "./process.js";
import { seccompProfileName, SeccompProfiles } from "./seccomp-profiles.js";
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

/** What a unit's create asks of the engine beyond the hardening every unit gets. */
export interface UnitEngineOptions {
  /** The OCI runtime Podman creates the unit with; unset leaves the host's default. */
  readonly ociRuntime?: OciRuntime | undefined;
  /** The seccomp profile file the unit runs under; unset leaves the host's default profile. */
  readonly seccompProfile?: string | undefined;
}

/**
 * The runtime is an option of podman itself, not of create, so it goes before the command. It is
 * a runtime name, never a path: a unit records the name, and every later command on the unit
 * resolves it again, through Podman's built-in table or the backend's own containers.conf.
 */
export function engineArgs(engine: UnitEngineOptions): string[] {
  return engine.ociRuntime === undefined ? [] : ["--runtime", engine.ociRuntime];
}

/** The seccomp option of a create or a run, which every unit carries after no-new-privileges. */
export function seccompArgs(profile: string | undefined): string[] {
  return profile === undefined ? [] : [`--security-opt=seccomp=${profile}`];
}

/** The slice option of a create or a run, which every container carries when one is configured. */
export function cgroupParentArgs(slice: string | undefined): string[] {
  return slice === undefined ? [] : ["--cgroup-parent", slice];
}

/**
 * No container keeps a log. The backend reads a container's output only from the client attached
 * to it and never through `podman logs`, while the host's default driver would also copy that
 * output, which can be client content, into the journal or a file that no lease limit covers.
 * The attached client receives the output under any driver.
 */
export const NO_CONTAINER_LOG = "--log-driver=none";

export function sandboxHardeningArgs(args: {
  readonly container: string;
  readonly entrypoint: string;
  readonly limits: Resources;
  readonly cgroupParent?: string | undefined;
  readonly seccompProfile?: string | undefined;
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
    NO_CONTAINER_LOG,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    ...seccompArgs(args.seccompProfile),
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
    ...cgroupParentArgs(args.cgroupParent),
  ];
}

export function podmanCreateArgv(args: UnitCreateSpec, engine: UnitEngineOptions = {}): string[] {
  const argv = [
    ...engineArgs(engine),
    "create",
    "--name",
    args.container,
    ...sandboxHardeningArgs({
      ...args,
      entrypoint: '["sleep","infinity"]',
      seccompProfile: engine.seccompProfile,
    }),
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

const OCI_RUNTIMES: ReadonlySet<string> = new Set(["crun", "runsc"]);

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** The seccomp options Podman recorded for a unit: none when it runs under the default profile. */
function recordedSeccomp(inspection: unknown): string[] {
  const options = record(record(inspection)["HostConfig"])["SecurityOpt"];
  return (Array.isArray(options) ? options : []).filter(
    (option): option is string => typeof option === "string" && option.startsWith("seccomp="),
  );
}

/** Why a unit does not run under the profile its create named; undefined when it does. */
function seccompProblem(
  profile: string,
  expected: string,
  observed: UnitObservation,
): string | undefined {
  const recorded = recordedSeccomp(observed.inspection);
  if (recorded.length !== 1 || recorded[0] !== `seccomp=${profile}`) {
    const seen = ["none", "another profile"][recorded.length] ?? "more than one profile";
    return `probe seccomp profile: observed ${seen}, expected the shipped ${expected} profile`;
  }
  // Mode 2 is a filter in force for the process that reads it; 0 is none and 1 is strict mode.
  const mode = /^Seccomp:\s*(\d+)$/m.exec(observed.status)?.[1];
  return mode === "2" ? undefined : `probe seccomp mode: observed ${mode ?? "missing"}, expected 2`;
}

/**
 * The engine options of a unit the lease lifecycle does not create, a dependency fetch unit or a
 * git-in import container, and what puts them in place first.
 */
export interface UnitEngine {
  readonly options: UnitEngineOptions;
  readonly prepare: () => Promise<void>;
}

export interface PodmanDialectOptions {
  readonly ociRuntime?: OciRuntime | undefined;
  readonly seccomp?: SeccompProfiles | undefined;
}

/** The lease unit lifecycle as rootless Podman runs it. */
export class PodmanDialect implements RuntimeDialect {
  private readonly ociRuntime: OciRuntime | undefined;
  private readonly seccomp: SeccompProfiles | undefined;
  /** Whether the backend probe the gate follows passed, with its unit created by this dialect. */
  private proven = false;
  /** How many backend probes have started, and the place in that order of the one followed. */
  private started = 0;
  private followed = 0;

  constructor(options: PodmanDialectOptions = {}) {
    this.ociRuntime = options.ociRuntime;
    this.seccomp = options.seccomp;
  }

  /**
   * crun is the runtime the backend is built and tested on, so it needs no proof. runsc changes
   * what a unit is, so no lease unit, fetch unit or import container is created under it until a
   * probe in this process has created, inspected and exercised its own unit under runsc, and none
   * after a probe failed. A probe that failed for a reason of the host's, such as a slow
   * `podman info`, closes the gate as well: nothing it reports says the runtime still works.
   */
  async prepare(purpose: "probe" | "unit"): Promise<void> {
    if (purpose === "unit" && this.ociRuntime === "runsc" && !this.proven)
      throw new Error("OCI runtime runsc has not passed the backend probe");
    await this.seccomp?.ensure();
  }

  private engine(kind: UnitCreateSpec["kind"]): UnitEngineOptions {
    return {
      ociRuntime: this.ociRuntime,
      seccompProfile: this.seccomp?.path(seccompProfileName(kind)),
    };
  }

  /** A fetch unit belongs to no lease kind and is created under the same options as one. */
  fetchEngine(): UnitEngine {
    return { options: this.engine(undefined), prepare: () => this.prepare("unit") };
  }

  /**
   * A git-in import container belongs to a terminal or scratch lease and runs none of its
   * commands: it runs Git over a bundle the client supplied. So it gets the stricter check-build
   * profile, not its lease kind's, which keeps tracing for debuggers that an import has no use
   * for. That is also the profile the probe unit loads, so a passed probe has shown this host
   * applies it. No narrower profile is shipped for it: Git comes from the lease's image, so
   * which calls an import needs is that image's to decide, not a list the backend could pin.
   */
  importEngine(): UnitEngine {
    return { options: this.engine(undefined), prepare: () => this.prepare("unit") };
  }

  createArgv(spec: UnitCreateSpec): string[] {
    return podmanCreateArgv(spec, this.engine(spec.kind));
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
    const message = text(result.stderr);
    return step === "create"
      ? /already exists/i.test(message) || lineHas(message, /name /i, / in use/i)
      : /in use|being used/i.test(message);
  }

  removed(result: CommandResult): boolean {
    return !result.timedOut && result.code === 0;
  }

  missing(result: CommandResult): boolean {
    if (result.timedOut || result.outputLimitReached) return false;
    const message = text(result.stderr);
    return /no such container/i.test(message) || lineHas(message, /container /i, / not found/i);
  }

  existsArgv(container: string): string[] {
    return ["container", "exists", container];
  }

  absent(result: CommandResult): boolean {
    return provesAbsence(result);
  }

  failure(step: UnitStep, result?: CommandResult): Error {
    const operation = FAILURE_OPERATIONS[step];
    return result === undefined
      ? new Error(`${operation} failed`)
      : podmanFailure(operation, result);
  }

  /**
   * Podman records the runtime and the seccomp option a unit was created with, and the kernel
   * reports the filter mode to a process inside it. An option the backend was not given is not
   * judged: such a unit runs on the host's defaults, as it did before the options existed.
   */
  unitProblem(spec: UnitCreateSpec, observed: UnitObservation): string | undefined {
    const { ociRuntime, seccompProfile } = this.engine(spec.kind);
    const runtime = record(observed.inspection)["OCIRuntime"];
    if (ociRuntime !== undefined && runtime !== ociRuntime) {
      const seen = typeof runtime === "string" ? runtime.slice(0, 64) : "none";
      return `probe OCI runtime: observed ${seen}, expected ${ociRuntime}`;
    }
    if (seccompProfile === undefined) return undefined;
    return seccompProblem(seccompProfile, seccompProfileName(spec.kind), observed);
  }

  /**
   * The gate follows the probe that started last, of those that have ended. A probe is never
   * cancelled, so a caller that stopped waiting for one may start the next before it ends. The
   * earlier one then holds the older evidence and changes nothing when it ends, whether it
   * passed or failed.
   */
  probing(): (passed: boolean) => void {
    this.started += 1;
    const order = this.started;
    return (passed): void => {
      if (order < this.followed) return;
      this.followed = order;
      // Units refused from here on name the gate but not what closed it, so the closing is logged.
      if (this.ociRuntime === "runsc" && this.proven && !passed)
        console.error(
          "OCI runtime runsc: the backend probe failed, so no unit is created under it until a probe passes",
        );
      this.proven = passed;
    };
  }
}

export const podmanDialect: RuntimeDialect = new PodmanDialect();

/**
 * The dialect, and the options of the units the lease lifecycle does not create, that a
 * backend's engine options select. With neither option set they are the plain Podman dialect and
 * no option at all.
 */
export function podmanEngine(
  options: Pick<LinuxBackendOptions, "ociRuntime" | "seccompProfiles">,
  root: string,
): {
  readonly dialect: RuntimeDialect;
  readonly fetch: UnitEngine;
  readonly gitImport: UnitEngine;
} {
  if (options.ociRuntime !== undefined && !OCI_RUNTIMES.has(options.ociRuntime))
    throw new BackendConfigError("INVALID_OPTION", "OCI runtime must be crun or runsc");
  const dialect = new PodmanDialect({
    ociRuntime: options.ociRuntime,
    seccomp: options.seccompProfiles === true ? new SeccompProfiles(root) : undefined,
  });
  return { dialect, fetch: dialect.fetchEngine(), gitImport: dialect.importEngine() };
}
