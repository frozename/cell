import type { Resources, SandboxKind } from "@cell/contract";
import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { ExecArgsSchema } from "@cell/contract";
import { readEnv, resolveRoot } from "@cell/executor";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { getgid, getuid } from "node:process";

import { containerCwd, podmanCreateArgv, probeMountsMatch } from "./paths.js";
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

interface IdMap {
  readonly container_id?: number;
  readonly host_id?: number;
  readonly size?: number;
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

interface Inspection {
  readonly Mounts?: readonly {
    readonly Type?: string;
    readonly Source?: string;
    readonly Destination?: string;
    readonly RW?: boolean;
    readonly Mode?: string;
    readonly Options?: readonly string[];
  }[];
  readonly Config?: { readonly User?: string };
  readonly EffectiveCaps?: readonly string[] | null;
  readonly IdMappings?: { readonly UIDMap?: readonly IdMap[]; readonly GIDMap?: readonly IdMap[] };
  readonly HostConfig?: {
    readonly Binds?: readonly string[];
    readonly Tmpfs?: Readonly<Record<string, string>>;
    readonly CapDrop?: readonly string[];
    readonly NetworkMode?: string;
    readonly UsernsMode?: string;
    readonly Privileged?: boolean;
    readonly SecurityOpt?: readonly string[];
    readonly User?: string;
    readonly ReadonlyRootfs?: boolean;
    readonly Memory?: number;
    readonly PidsLimit?: number;
    readonly NanoCpus?: number;
    readonly CpuQuota?: number;
    readonly CpuPeriod?: number;
  };
}

const UNAVAILABLE = "Podman must be rootless with cgroup v2 and the configured storage root";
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

async function makeWorkspaceDirectory(path: string): Promise<void> {
  const created = await Bun.spawn({
    cmd: ["/bin/mkdir", path],
    env: { PATH: "/usr/bin:/bin" },
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
  if (created !== 0) throw new Error("workspace directory could not be created");
}
function mapsSandboxIdentity(maps: readonly IdMap[] | undefined): boolean {
  return (
    maps?.some((mapping) => {
      const containerId = mapping.container_id;
      const hostId = mapping.host_id;
      const size = mapping.size;
      return (
        containerId !== undefined &&
        hostId !== undefined &&
        size !== undefined &&
        containerId <= 1000 &&
        containerId + size > 1000 &&
        hostId + (1000 - containerId) >= 1 &&
        !maps.some(
          (range) =>
            range.host_id !== undefined &&
            range.size !== undefined &&
            range.host_id <= 0 &&
            range.host_id + range.size > 0,
        )
      );
    }) ?? false
  );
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

function parseJson(value: Uint8Array): unknown {
  return JSON.parse(text(value)) as unknown;
}

function parseProcMap(value: string): readonly IdMap[] | undefined {
  const rows = value
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  if (rows.some((row) => row.length !== 3 || row.some((entry) => !Number.isSafeInteger(entry))))
    return undefined;
  const maps: IdMap[] = [];
  for (const row of rows) {
    const container_id = row[0];
    const host_id = row[1];
    const size = row[2];
    if (
      container_id === undefined ||
      host_id === undefined ||
      size === undefined ||
      container_id < 0 ||
      host_id < 0 ||
      size < 1
    )
      return undefined;
    maps.push({ container_id, host_id, size });
  }
  return maps;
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

function safeProbeResources(config: Inspection["HostConfig"], limits: Resources): boolean {
  return (
    config?.Memory === limits.memGiB * 1024 ** 3 &&
    config.PidsLimit === limits.pids &&
    (config.NanoCpus === (limits.cpuPct / 100) * 1_000_000_000 ||
      (config.CpuQuota === limits.cpuPct * 1000 && config.CpuPeriod === 100_000))
  );
}

function safeProbeConfiguration(
  values: readonly Inspection[],
  capEff: string | undefined,
): boolean {
  const value = values[0];
  if (value === undefined) return false;
  const config = value.HostConfig;
  return (
    values.length === 1 &&
    config?.NetworkMode === "none" &&
    config.Privileged === false &&
    config.CapDrop !== undefined &&
    config.CapDrop.length > 0 &&
    config.CapDrop.every((capability) => /^CAP_[A-Z0-9_]+$/.test(capability)) &&
    config.UsernsMode === "auto" &&
    value.Config?.User === "1000:1000" &&
    (value.EffectiveCaps === undefined ||
      value.EffectiveCaps === null ||
      value.EffectiveCaps.length === 0) &&
    capEff === "0000000000000000" &&
    config.ReadonlyRootfs === true &&
    config.SecurityOpt?.includes("no-new-privileges") === true
  );
}

function safeProbeIdentity(
  identity: { readonly uid: number; readonly gid: number },
  serviceUid: number,
  serviceGid: number,
  uidMap: readonly IdMap[] | undefined,
  gidMap: readonly IdMap[] | undefined,
): boolean {
  return (
    identity.uid === serviceUid &&
    identity.gid === serviceGid &&
    uidMap !== undefined &&
    gidMap !== undefined &&
    mapsSandboxIdentity(uidMap) &&
    mapsSandboxIdentity(gidMap)
  );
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
      ...extras,
    };
  }

  async probe(): Promise<BackendProbe> {
    try {
      const result = await this.run(this.base(["info", "--format", "json"]));
      if (result.code !== 0)
        return { available: false, detail: podmanFailure("Podman info", result).message };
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
    let safe = false;
    let cleanupFailure: Error | undefined;
    try {
      safe = await this.inspectProbeUnit(unit, workspace, limits);
    } finally {
      const removedUnit = await this.remove(unit);
      const removedWorkspace = await this.removeProbeWorkspace(workspace);
      cleanupFailure = removedUnit.error ?? removedWorkspace.error;
      safe = safe && removedUnit.removed && removedWorkspace.removed;
    }
    return safe
      ? { available: true, detail: "rootless Podman with cgroup v2" }
      : { available: false, detail: cleanupFailure?.message ?? UNAVAILABLE };
  }

  private async inspectProbeUnit(
    unit: string,
    workspace: string,
    limits: Resources,
  ): Promise<boolean> {
    const started = await this.run(this.base(["start", unit]));
    if (started.code !== 0) throw podmanFailure("Podman start probe unit", started);
    const inspected = await this.run(this.base(["inspect", unit]));
    if (inspected.code !== 0) throw podmanFailure("Podman inspect probe unit", inspected);
    const values = parseJson(inspected.stdout) as Inspection[];
    const identity = this.identityProvider();
    const uidCheck = await this.run(this.base(["exec", unit, "cat", "/proc/self/uid_map"]));
    if (uidCheck.code !== 0) throw podmanFailure("Podman probe UID map", uidCheck);
    const gidCheck = await this.run(this.base(["exec", unit, "cat", "/proc/self/gid_map"]));
    if (gidCheck.code !== 0) throw podmanFailure("Podman probe GID map", gidCheck);
    const capsCheck = await this.run(this.base(["exec", unit, "cat", "/proc/self/status"]));
    if (capsCheck.code !== 0) throw podmanFailure("Podman probe capabilities", capsCheck);
    const uidMap = parseProcMap(text(uidCheck.stdout));
    const gidMap = parseProcMap(text(gidCheck.stdout));
    const capEff = /^CapEff:\s*([0-9a-f]+)$/m.exec(text(capsCheck.stdout))?.[1];
    return (
      safeProbeConfiguration(values, capEff) &&
      probeMountsMatch(values[0], workspace, this.dependencyRoot) &&
      safeProbeResources(values[0]?.HostConfig, limits) &&
      safeProbeIdentity(identity, this.serviceUid, this.serviceGid, uidMap, gidMap)
    );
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
    argv.push(
      container,
      "setsid",
      "/bin/sh",
      "-c",
      'marker=$1; shift; "$@" & child=$!; wait "$child"',
      "cell-exec",
      invocationMarker,
      ...args.argv,
    );
    const kind = this.kinds.get(args.leaseId);
    const request: CommandRequest = {
      argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
      env,
      ...(args.stdin === null ? {} : { stdin: args.stdin }),
      timeoutMs: args.limits.timeoutS * 1000,
      outputMaxBytes: args.limits.outputMaxBytes,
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
        timeoutMs: 10_000,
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
          'marker=$1; self=$(/bin/cat /proc/self/stat) || exit 1; fields=${self##*) }; set -- $fields; management_group=$3; members=""; groups=""; for stat in /proc/[0-9]*/stat; do [ -r "$stat" ] || continue; pid=${stat#/proc/}; pid=${pid%/stat}; /bin/grep -aFq -- "$marker" "/proc/$pid/cmdline" 2>/dev/null || continue; row=$(/bin/cat "$stat") || continue; fields=${row##*) }; set -- $fields; [ "$3" = "$management_group" ] && continue; members="$members $pid"; groups="$groups $3"; done; [ -n "$members" ] || exit 1; changed=1; while [ "$changed" = 1 ]; do changed=0; for stat in /proc/[0-9]*/stat; do [ -r "$stat" ] || continue; pid=${stat#/proc/}; pid=${pid%/stat}; row=$(/bin/cat "$stat") || continue; fields=${row##*) }; set -- $fields; parent=$2; group=$3; case " $members " in *" $parent "*) case " $members " in *" $pid "*) : ;; *) [ "$group" = "$management_group" ] && continue; members="$members $pid"; groups="$groups $group"; changed=1 ;; esac ;; esac; done; done; for group in $groups; do /bin/kill -TERM -- "-$group" 2>/dev/null || :; done; /bin/sleep 0.1; for group in $groups; do /bin/kill -KILL -- "-$group" 2>/dev/null || :; done; /bin/sleep 0.1; for group in $groups; do /bin/kill -0 -- "-$group" 2>/dev/null && exit 1; done',
          "cell-reap",
          invocationMarker,
        ],
        { timeoutMs: 10_000, outputMaxBytes: 4096 },
      ),
    );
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
