import type { Resources, SandboxKind } from "@cell/contract";
import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { ExecArgsSchema } from "@cell/contract";
import { readEnv, resolveRoot } from "@cell/executor";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { getgid, getuid } from "node:process";

import { invocationCleanupScript } from "./cleanup.js";
import { EXEC_WRAPPER } from "./exec-wrapper.js";
import { containerCwd, podmanCreateArgv, probeMountsReason } from "./paths.js";
import {
  type Inspection,
  probeCapEffReason,
  probeConfigurationReason,
  probeIdentityReason,
  probeResourceReason,
} from "./probe-checks.js";
import { requireProbeCommand } from "./probe-command.js";
import { parseJson, parseProcMap } from "./probe-data.js";
import {
  type CommandRequest,
  type CommandResult,
  podmanFailure,
  runPodmanProcess,
} from "./process.js";

export type { CommandRequest, CommandResult } from "./process.js";

export interface LinuxBackendOptions {
  readonly root?: string;
  readonly workspaceRoot: string;
  readonly dependencyRoot: string;
  readonly imageAllowlist: readonly string[];
  readonly podmanPath: string;
  readonly home: string;
  readonly configHome: string;
  readonly containersConfig: string;
  readonly serviceUid: number;
  readonly serviceGid: number;
  readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  readonly idSource?: () => string;
  readonly envAllowlist: readonly string[];
}

export interface CreateUnitArgs {
  readonly leaseId: string;
  readonly kind: SandboxKind;
  readonly limits: Resources;
  readonly image: string;
  readonly runtimeNetwork?: "none" | "brokered" | "lease-private" | "open";
}

export interface SpawnInArgs {
  readonly leaseId: string;
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: Uint8Array | null;
  readonly limits: Resources;
  readonly signal: AbortSignal;
}

interface RemovalResult {
  readonly removed: boolean;
  readonly error?: Error;
}

interface PodmanInfo {
  readonly host?: {
    readonly security?: { readonly rootless?: boolean };
    readonly cgroupManager?: string;
    readonly cgroupVersion?: string;
    readonly cgroupControllers?: readonly string[];
  };
  readonly store?: { readonly graphRoot?: string; readonly runRoot?: string };
}

const UNAVAILABLE = "Podman must be rootless with cgroup v2 and the configured storage root";
const MANAGEMENT_OUTPUT_MAX_BYTES = 1_048_576;
const TIMEOUT_MS = { management: 30_000, probe: 5_000, cleanup: 2_000 };
const INVOCATION_ENVIRONMENT_NAME = ["CELL", "INVOCATION"].join("_");
const RESERVED_ENV = new Set([
  "CONTAINER_HOST",
  "CONTAINERS_CONF",
  "CONTAINERS_CONF_OVERRIDE",
  "CONTAINERS_STORAGE_CONF",
  "DBUS_SESSION_BUS_ADDRESS",
  "DOCKER_HOST",
  "HOME",
  "PATH",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
]);

function text(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

async function realPath(path: string): Promise<string> {
  const child = Bun.spawn({
    cmd: ["/bin/sh", "-c", 'cd "$1" && pwd -P', "cell-realpath", path],
    env: { PATH: "/usr/bin:/bin" },
    stdout: "pipe",
    stderr: "ignore",
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error("probe mount source could not be resolved");
  return output.endsWith("\n") ? output.slice(0, -1) : output;
}

async function makeWorkspaceDirectory(path: string): Promise<void> {
  const created = await Bun.spawn({
    cmd: ["/bin/mkdir", path],
    env: { PATH: "/usr/bin:/bin" },
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
  if (created !== 0) throw new Error("workspace directory could not be created");
}
function safeLeaseName(leaseId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(leaseId)) throw new Error("invalid lease id");
  return `cell-${leaseId}`;
}

function confinedPath(path: string, root: string): boolean {
  if (!isAbsolute(path) || path.includes(":") || path.includes(",")) return false;
  const segments = path.slice(1).split(sep);
  if (segments.some((part) => part === ".." || part === "." || part === "")) return false;
  const pathRelative = relative(root, path);
  return (
    pathRelative !== "" &&
    pathRelative !== ".." &&
    !pathRelative.startsWith(`..${sep}`) &&
    !isAbsolute(pathRelative)
  );
}

function safeVolumeSource(path: string): boolean {
  return (
    isAbsolute(path) &&
    !path.includes(":") &&
    !path.includes(",") &&
    !path
      .slice(1)
      .split(sep)
      .some((part) => part === ".." || part === "." || part === "")
  );
}

function safeToRemove(code: number, stderr: Uint8Array): boolean {
  return code === 0 || /no such container|container .* not found/i.test(text(stderr));
}

function runtimeUnavailableReason(
  info: PodmanInfo,
  storageRoot: string,
  runRoot: string,
): string | undefined {
  if (info.host?.security?.rootless !== true) return "Podman is not running rootless";
  if (info.host.cgroupManager !== "systemd") return "Podman requires the systemd cgroup manager";
  if (info.host.cgroupVersion !== "v2") return "Podman requires cgroup v2";
  const controllers = new Set(info.host.cgroupControllers ?? []);
  const missingControllers = ["memory", "pids", "cpu"].filter(
    (controller) => !controllers.has(controller),
  );
  if (missingControllers.length > 0)
    return `Podman cgroup v2 controllers are not delegated: ${missingControllers.join(", ")}`;
  if (info.store?.graphRoot !== storageRoot || info.store.runRoot !== runRoot)
    return "Podman is using an unexpected storage root";
  return undefined;
}

function isDigestImage(image: string | undefined): image is string {
  return image !== undefined && !image.startsWith("-") && /^.+@sha256:[a-f0-9]{64}$/.test(image);
}

function probeStaticInspectionReason(
  values: readonly Inspection[],
  limits: Resources,
  workspaceRealpath: string,
  dependenciesRealpath: string,
): string | undefined {
  const configurationProblem = probeConfigurationReason(values);
  if (configurationProblem !== undefined) return configurationProblem;
  const mountProblem = probeMountsReason(values[0], workspaceRealpath, dependenciesRealpath);
  if (mountProblem !== undefined) return mountProblem;
  return probeResourceReason(values[0]?.HostConfig, limits);
}

/** Rootless Podman backend with one fresh container per lease. */
export class LinuxContainerBackend implements IsolationBackend {
  readonly flavour = "linux-container" as const;
  private readonly root: string;
  private readonly workspaceRoot: string;
  private readonly dependencyRoot: string;
  private readonly images: ReadonlySet<string>;
  private readonly podmanPath: string;
  private readonly childEnvironment: Readonly<Record<string, string>>;
  private readonly serviceUid: number;
  private readonly serviceGid: number;
  private readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  private readonly envAllowlist: ReadonlySet<string>;
  private readonly idSource: () => string;
  private readonly kinds = new Map<string, SandboxKind>();
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly storageRoot: string;
  private readonly runRoot: string;

  constructor(options: LinuxBackendOptions) {
    this.root = options.root ?? resolveRoot();
    if (!isAbsolute(this.root)) throw new Error("state root must be absolute");
    if (
      ![
        options.workspaceRoot,
        options.dependencyRoot,
        options.home,
        options.configHome,
        options.containersConfig,
      ].every(isAbsolute)
    ) {
      throw new Error("backend roots must be absolute");
    }
    if (
      !confinedPath(options.workspaceRoot, this.root) ||
      !safeVolumeSource(options.dependencyRoot)
    )
      throw new Error("workspace and dependency roots must be safe volume sources");
    if (
      ![options.home, options.configHome, options.containersConfig].every((path) =>
        confinedPath(path, this.root),
      )
    )
      throw new Error("Podman configuration paths must be beneath the state root");
    if (!isAbsolute(options.podmanPath)) throw new Error("Podman path must be absolute");
    const serviceIdentity = options.identityProvider();
    const serviceUid = new Intl.NumberFormat("en-US", {
      useGrouping: false,
      maximumFractionDigits: 0,
    }).format(serviceIdentity.uid);
    this.workspaceRoot = options.workspaceRoot;
    this.dependencyRoot = options.dependencyRoot;
    this.images = new Set(options.imageAllowlist);
    this.podmanPath = options.podmanPath;
    this.childEnvironment = {
      HOME: options.home,
      XDG_CONFIG_HOME: options.configHome,
      CONTAINERS_CONF: options.containersConfig,
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: `/run/user/${serviceUid}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${serviceUid}/bus`,
    };
    this.serviceUid = options.serviceUid;
    this.serviceGid = options.serviceGid;
    this.identityProvider = options.identityProvider;
    this.envAllowlist = new Set(options.envAllowlist);
    if (
      options.envAllowlist.some(
        (key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || RESERVED_ENV.has(key),
      )
    )
      throw new Error("invalid command environment allowlist");
    this.idSource = options.idSource ?? randomUUID;
    this.storageRoot = join(this.root, "podman", "root");
    this.runRoot = `/run/user/${serviceUid}/cell-podman`;
    if (this.runRoot.length > 50) throw new Error("Podman runroot exceeds the 50 character limit");
    this.run = (request): Promise<CommandResult> => runPodmanProcess(request);
  }

  private base(argv: readonly string[], extras: Partial<CommandRequest> = {}): CommandRequest {
    return {
      argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
      env: this.childEnvironment,
      timeoutMs: TIMEOUT_MS.management,
      ...extras,
    };
  }

  async probe(): Promise<BackendProbe> {
    try {
      const result = await this.run(
        this.base(["info", "--format", "json"], {
          outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
          timeoutMs: TIMEOUT_MS.probe,
        }),
      );
      if (result.code !== 0)
        return { available: false, detail: podmanFailure("Podman info", result).message };
      if (result.outputLimitReached)
        return { available: false, detail: "Podman info output truncated" };
      const info = parseJson(result.stdout) as PodmanInfo;
      const runtimeProblem = runtimeUnavailableReason(info, this.storageRoot, this.runRoot);
      if (runtimeProblem !== undefined) return { available: false, detail: runtimeProblem };
      const probeImage = [...this.images][0];
      if (!isDigestImage(probeImage)) return { available: false, detail: UNAVAILABLE };
      const probeId = this.idSource();
      if (!/^[A-Za-z0-9_-]+$/.test(probeId))
        return { available: false, detail: "Podman probe id source returned an invalid id" };
      return await this.probeUnit(probeImage, probeId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : UNAVAILABLE;
      return { available: false, detail: detail.slice(0, 4096) };
    }
  }

  private async probeUnit(image: string, probeId: string): Promise<BackendProbe> {
    const leaseId = `probe-${probeId}`;
    const unit = safeLeaseName(leaseId);
    const workspace = join(this.workspaceRoot, leaseId);
    const limits: Resources = {
      memGiB: 1,
      cpuPct: 100,
      pids: 32,
      timeoutS: 5,
      outputMaxBytes: 4096,
    };
    await makeWorkspaceDirectory(workspace);
    const created = await this.run(
      this.base(
        podmanCreateArgv({
          container: unit,
          image,
          workspace,
          limits,
          dependencies: this.dependencyRoot,
        }),
      ),
    );
    if (created.code !== 0) {
      await this.removeProbeWorkspace(workspace);
      return {
        available: false,
        detail: podmanFailure("Podman create probe unit", created).message,
      };
    }
    let inspectionProblem: string | undefined;
    let cleanupFailure: Error | undefined;
    try {
      inspectionProblem = await this.inspectProbeUnit(unit, workspace, limits);
    } finally {
      const removedUnit = await this.remove(unit);
      const removedWorkspace = await this.removeProbeWorkspace(workspace);
      cleanupFailure = removedUnit.error ?? removedWorkspace.error;
      if (!removedUnit.removed || !removedWorkspace.removed)
        inspectionProblem ??= cleanupFailure?.message ?? "Podman probe cleanup failed";
    }
    return inspectionProblem === undefined
      ? { available: true, detail: "rootless Podman with cgroup v2" }
      : { available: false, detail: inspectionProblem.slice(0, 4096) };
  }

  private async inspectProbeUnit(
    unit: string,
    workspace: string,
    limits: Resources,
  ): Promise<string | undefined> {
    const started = await this.run(this.base(["start", unit]));
    requireProbeCommand("Podman start probe unit", started);
    const inspected = await this.run(
      this.base(["inspect", unit], { outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES }),
    );
    requireProbeCommand(
      "Podman inspect probe unit",
      inspected,
      "Podman inspect probe unit output truncated",
    );
    const values = parseJson(inspected.stdout) as Inspection[];
    const identity = this.identityProvider();
    const staticProblem = probeStaticInspectionReason(
      values,
      limits,
      await realPath(workspace),
      await realPath(this.dependencyRoot),
    );
    if (staticProblem !== undefined) return staticProblem;
    const initProblem = await this.probeInitReason(unit);
    if (initProblem !== undefined) return initProblem;
    const stdinProblem = await this.probeExecWrapper(unit);
    if (stdinProblem !== undefined) return stdinProblem;
    const uidCheck = await this.run(
      this.base(["exec", unit, "cat", "/proc/self/uid_map"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand("Podman probe UID map", uidCheck, "Podman probe UID map output truncated");
    const gidCheck = await this.run(
      this.base(["exec", unit, "cat", "/proc/self/gid_map"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand("Podman probe GID map", gidCheck, "Podman probe GID map output truncated");
    const capsCheck = await this.run(
      this.base(["exec", unit, "cat", "/proc/self/status"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand(
      "Podman probe capabilities",
      capsCheck,
      "Podman probe capabilities output truncated",
    );
    const uidMap = parseProcMap(text(uidCheck.stdout));
    const gidMap = parseProcMap(text(gidCheck.stdout));
    const capEff = /^CapEff:\s*([0-9a-f]+)$/m.exec(text(capsCheck.stdout))?.[1];
    const identityProblem = probeIdentityReason(
      identity,
      this.serviceUid,
      this.serviceGid,
      uidMap,
      gidMap,
    );
    if (identityProblem !== undefined) return identityProblem;
    return probeCapEffReason(capEff);
  }

  private async probeExecWrapper(unit: string): Promise<string | undefined> {
    const stdinProbe = await this.run(
      this.base(
        [
          "exec",
          "--interactive",
          "--user=1000:1000",
          unit,
          "setsid",
          "/bin/sh",
          "-c",
          EXEC_WRAPPER,
          "cell-exec",
          "cell-probe-stdin",
          "/bin/sh",
          "-c",
          "command -v cat >/dev/null && command -v sleep >/dev/null && exec /bin/cat",
        ],
        { stdin: new TextEncoder().encode("probe stdin\nsecond line\n") },
      ),
    );
    if (stdinProbe.code !== 0)
      return "Podman probe exec wrapper requires mktemp, mkfifo, cat, and sleep";
    if (text(stdinProbe.stdout) !== "probe stdin\nsecond line\n")
      return "Podman probe exec wrapper did not preserve stdin";
    return undefined;
  }

  private async probeInitReason(unit: string): Promise<string | undefined> {
    const initCheck = await this.run(
      this.base(["exec", unit, "cat", "/proc/1/comm"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    if (initCheck.code !== 0)
      return `Podman --init is unavailable: ${podmanFailure("Podman init probe", initCheck).message}`;
    if (initCheck.outputLimitReached) throw new Error("Podman init probe output truncated");
    // Podman bind-mounts its init (catatonit) as /run/podman-init, so PID 1 reports either name.
    const initName = text(initCheck.stdout).trim();
    if (initName !== "podman-init" && initName !== "catatonit")
      return `Podman --init probe expected podman-init or catatonit as PID 1, observed ${initName.slice(0, 120) || "empty output"}`;
    return undefined;
  }

  async createUnit(args: CreateUnitArgs): Promise<void> {
    const container = safeLeaseName(args.leaseId);
    if (
      !["check", "build", "terminal", "scratch"].includes(args.kind) ||
      (args.runtimeNetwork !== undefined && args.runtimeNetwork !== "none")
    )
      throw new Error("unsupported sandbox policy");
    if (
      args.image.startsWith("-") ||
      !this.images.has(args.image) ||
      !/^.+@sha256:[a-f0-9]{64}$/.test(args.image)
    )
      throw new Error("image is not allowlisted");
    const workspace = join(this.workspaceRoot, args.leaseId);
    await makeWorkspaceDirectory(workspace);
    const argv = podmanCreateArgv({
      container,
      image: args.image,
      workspace,
      limits: args.limits,
      dependencies: this.dependencyRoot,
    });
    const created = await this.run(this.base(argv));
    if (created.code !== 0) {
      if (/already exists|name .* in use/i.test(text(created.stderr))) {
        await this.removeProbeWorkspace(workspace);
        throw new Error(
          `isolation unit name conflict: ${text(created.stderr).slice(0, 4096).trim()}`,
        );
      }
      await this.removeProbeWorkspace(workspace);
      throw podmanFailure("Podman create isolation unit", created);
    }
    this.kinds.set(args.leaseId, args.kind);
  }

  async startUnit(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    try {
      const started = await this.run(this.base(["start", container]));
      if (started.code !== 0) throw podmanFailure("Podman start isolation unit", started);
    } catch (error) {
      const removed = await this.remove(container);
      if (!removed.removed)
        throw new Error(
          `slot must be retired: unit cleanup could not be proven: ${removed.error?.message ?? "Podman removal failed"}`,
          { cause: error },
        );
      throw error;
    }
  }

  async spawnIn(args: SpawnInArgs): Promise<CommandResult> {
    const cwd = containerCwd(args.cwd);
    // Resolving this path inside the isolation unit keeps symlink targets within the container boundary.
    const checked = ExecArgsSchema.safeParse({
      execId: "backend",
      argv: args.argv,
      cwd: args.cwd,
      env: args.env,
      timeoutS: args.limits.timeoutS,
      outputMaxBytes: args.limits.outputMaxBytes,
    });
    if (
      !checked.success ||
      Object.keys(args.env).some((key) => !this.envAllowlist.has(key) || RESERVED_ENV.has(key))
    )
      throw new Error("invalid command environment or arguments");
    const container = safeLeaseName(args.leaseId);
    const invocationId = this.idSource();
    if (!/^[A-Za-z0-9_-]+$/.test(invocationId)) throw new Error("invalid invocation id");
    const invocationMarker = `cell-exec-${invocationId}`;
    const argv = [
      "exec",
      ...(args.stdin === null ? [] : ["--interactive"]),
      "--user=1000:1000",
      "--workdir",
      cwd,
    ];
    const env = { ...this.childEnvironment };
    // sandbox-v1 section 8 leaves NUL handling open; this backend adds no extra rule.
    for (const [key, value] of Object.entries(args.env).sort(([a], [b]) => a.localeCompare(b))) {
      argv.push("--env", key);
      env[key] = value;
    }
    argv.push("--env", INVOCATION_ENVIRONMENT_NAME);
    env[INVOCATION_ENVIRONMENT_NAME] = invocationMarker;
    argv.push(
      container,
      "setsid",
      "/bin/sh",
      "-c",
      EXEC_WRAPPER,
      "cell-exec",
      invocationMarker,
      ...args.argv,
    );
    const kind = this.kinds.get(args.leaseId);
    const request: CommandRequest = {
      argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
      env,
      ...(args.stdin === null ? {} : { stdin: args.stdin }),
      outputMaxBytes: args.limits.outputMaxBytes,
      streamsClosedMarker: `${invocationMarker}:streams-closed`,
      timeoutMs: args.limits.timeoutS * 1000,
      signal: args.signal,
      afterExit: async (): Promise<void> => {
        if (kind === "check" || kind === "build") {
          await this.reap(args.leaseId);
        } else if (args.signal.aborted) {
          await this.stopInvocation(args.leaseId, invocationMarker);
        }
      },
      onDrainTimeout: async (): Promise<void> => {
        if (kind === "check" || kind === "build") {
          await this.reap(args.leaseId);
        } else {
          await this.stopInvocation(args.leaseId, invocationMarker);
        }
      },
    };
    let result: CommandResult;
    try {
      result = await this.run(request);
    } catch (error) {
      if (kind === "check" || kind === "build") {
        await this.requireReap(args.leaseId);
      } else if (args.signal.aborted) {
        await this.stopInvocation(args.leaseId, invocationMarker);
      }
      throw error;
    }
    return result;
  }

  async execUnit(args: SpawnInArgs): Promise<CommandResult> {
    return await this.spawnIn(args);
  }

  async killUnit(leaseId: string): Promise<boolean> {
    const removed = await this.remove(safeLeaseName(leaseId));
    if (removed.removed) this.kinds.delete(leaseId);
    return removed.removed;
  }

  async releaseUnit(leaseId: string): Promise<void> {
    const removed = await this.remove(safeLeaseName(leaseId));
    if (!removed.removed)
      throw removed.error ?? new Error("slot must be retired: unit cleanup could not be proven");
    this.kinds.delete(leaseId);
  }

  async reap(leaseId: string): Promise<void> {
    // Restart retains the workspace and clears tmpfs /tmp and /home for the next exec.
    const restarted = await this.run(
      this.base(["restart", "--time", "0", safeLeaseName(leaseId)], {
        timeoutMs: TIMEOUT_MS.cleanup,
        outputMaxBytes: 4096,
      }),
    );
    if (restarted.code !== 0) throw podmanFailure("Podman restart for lease reaping", restarted);
  }

  private async stopInvocation(leaseId: string, invocationMarker: string): Promise<void> {
    const stopped = await this.run(
      this.base(
        [
          "exec",
          "--user=1000:1000",
          safeLeaseName(leaseId),
          "/bin/sh",
          "-c",
          invocationCleanupScript(),
          "cell-reap",
          invocationMarker,
        ],
        { timeoutMs: TIMEOUT_MS.cleanup, outputMaxBytes: 4096 },
      ),
    );
    if (stopped.code === 127)
      throw new Error("slot must be retired: Podman invocation cleanup tooling is missing");
    if (stopped.code === 64)
      throw podmanFailure("Podman invocation cleanup script usage or parse", stopped);
    if (stopped.code !== 0) throw podmanFailure("Podman invocation cleanup", stopped);
  }

  async removeWorkspaceTree(leaseId: string): Promise<void> {
    const path = join(this.workspaceRoot, safeLeaseName(leaseId).slice("cell-".length));
    const removed = await this.run(
      this.base(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", path], {
        timeoutMs: 30_000,
        outputMaxBytes: 4096,
      }),
    );
    if (removed.code !== 0) throw podmanFailure("Podman workspace removal", removed);
  }

  async cleanup(leaseId: string): Promise<void> {
    await this.releaseUnit(leaseId);
  }

  private async remove(container: string): Promise<RemovalResult> {
    try {
      const removed = await this.run(
        this.base(["rm", "--force", "--volumes", "--time", "0", container], {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      if (safeToRemove(removed.code, removed.stderr)) return { removed: true };
      const error = podmanFailure("Podman unit removal", removed);
      console.error(error.message);
      return { removed: false, error };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Podman unit removal failed");
      console.error(failure.message);
      return { removed: false, error: failure };
    }
  }

  private async removeProbeWorkspace(path: string): Promise<RemovalResult> {
    try {
      const removed = await this.run(
        this.base(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", path], {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      if (removed.code === 0) return { removed: true };
      const error = podmanFailure("Podman probe workspace removal", removed);
      console.error(error.message);
      return { removed: false, error };
    } catch (error) {
      const failure =
        error instanceof Error ? error : new Error("Podman probe workspace removal failed");
      console.error(failure.message);
      return { removed: false, error: failure };
    }
  }

  private async requireReap(leaseId: string): Promise<void> {
    try {
      await this.reap(leaseId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Podman lease reaping failed";
      throw new Error(`slot must be retired: lease processes could not be reaped: ${detail}`, {
        cause: error,
      });
    }
  }
}

/** Backend exposed by the Linux platform dispatch. */
export function linuxBackends(options?: LinuxBackendOptions): readonly IsolationBackend[] {
  if (options !== undefined) return [new LinuxContainerBackend(options)];
  const root = readEnv("CELL_ROOT") ?? resolveRoot();
  const identityProvider = (): { readonly uid: number; readonly gid: number } => {
    const uid = getuid?.();
    const gid = getgid?.();
    if (uid === undefined || gid === undefined)
      throw new Error("Linux service identity is unavailable");
    return { uid, gid };
  };
  const serviceIdentity = identityProvider();
  return [
    new LinuxContainerBackend({
      root,
      workspaceRoot: join(root, "workspaces"),
      dependencyRoot: join(root, "dependencies"),
      imageAllowlist: [],
      podmanPath: "/usr/bin/podman",
      home: join(root, "podman", "home"),
      configHome: join(root, "podman", "config"),
      containersConfig: join(root, "podman", "containers.conf"),
      serviceUid: serviceIdentity.uid,
      serviceGid: serviceIdentity.gid,
      identityProvider,
      envAllowlist: [],
    }),
  ];
}
