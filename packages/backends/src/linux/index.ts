import type { Resources, SandboxKind } from "@cell/contract";
import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { ExecArgsSchema } from "@cell/contract";
import { readEnv, resolveRoot } from "@cell/executor";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { getgid, getuid } from "node:process";

import { invocationCleanupScript } from "./cleanup.js";
import { INVOCATION_ENVIRONMENT_NAME, isAllowedCommandEnvironment } from "./environment.js";
import { EXEC_WRAPPER } from "./exec-wrapper.js";
import { containerCwd, podmanCreateArgv } from "./paths.js";
import { type Inspection, probeCapEffReason, probeIdentityReason } from "./probe-checks.js";
import { requireProbeCommand } from "./probe-command.js";
import { parseJson, parseProcMap } from "./probe-data.js";
import {
  type CommandRequest,
  type CommandResult,
  podmanFailure,
  runPodmanProcess,
} from "./process.js";
import {
  assertValidExecId,
  confinedPath,
  isDigestImage,
  isSafeId,
  makeWorkspaceDirectory,
  type PodmanInfo,
  probeStaticInspectionReason,
  realPath,
  runtimeUnavailableReason,
  safeLeaseName,
  safeToRemove,
  safeVolumeSource,
  text,
} from "./validation.js";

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
  /** Bound on the probe's `podman info`; a cold rootless start can take several seconds. Default 30 s. */
  readonly probeInfoTimeoutMs?: number;
}

export interface CreateUnitArgs {
  readonly leaseId: string;
  readonly kind: SandboxKind;
  readonly limits: Resources;
  readonly image: string;
  readonly runtimeNetwork?: "none" | "brokered" | "lease-private" | "open";
}

/** Outcome of a public invocation stop. `"unproven"` means the lease's slot must be retired. */
export type InvocationStopResult = "proven" | "unproven";

export interface SpawnInArgs {
  readonly leaseId: string;
  /** Addresses this invocation for `stopInvocation`; validated like a lease id. */
  readonly execId: string;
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

function invocationMarker(execId: string): string {
  return `cell-exec-${createHash("sha256").update(execId).digest("hex")}`;
}

interface InvocationState {
  state: "pending" | "launched" | "exited" | "cancelled";
}

const UNAVAILABLE = "Podman must be rootless with cgroup v2 and the configured storage root";
const MANAGEMENT_OUTPUT_MAX_BYTES = 1_048_576;
const TIMEOUT_MS = { management: 30_000, cleanup: 2_000 };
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
  private readonly probeInfoTimeoutMs: number;
  private readonly kinds = new Map<string, SandboxKind>();
  private readonly retiredLeases = new Set<string>();
  private readonly invocations = new Map<string, Map<string, InvocationState>>();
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
    if (options.envAllowlist.some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)))
      throw new Error("invalid command environment allowlist");
    this.idSource = options.idSource ?? randomUUID;
    this.probeInfoTimeoutMs = options.probeInfoTimeoutMs ?? TIMEOUT_MS.management;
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
          timeoutMs: this.probeInfoTimeoutMs,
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
      if (!isSafeId(probeId))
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
    const container = safeLeaseName(args.leaseId);
    assertValidExecId(args.execId);
    if (this.retiredLeases.has(args.leaseId))
      throw new Error("slot must be retired: lease cleanup could not be proven");
    const cwd = this.validateSpawnArgs(args);
    const entries = this.invocations.get(args.leaseId) ?? new Map<string, InvocationState>();
    if (entries.has(args.execId)) throw new Error("duplicate exec id");
    const invocation: InvocationState = { state: "pending" };
    entries.set(args.execId, invocation);
    this.invocations.set(args.leaseId, entries);
    await Promise.resolve();
    if (invocation.state === "cancelled") throw new Error("invocation cancelled before launch");
    const marker = invocationMarker(args.execId);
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
    env[INVOCATION_ENVIRONMENT_NAME] = marker;
    argv.push(
      container,
      "setsid",
      "/bin/sh",
      "-c",
      EXEC_WRAPPER,
      "cell-exec",
      marker,
      ...args.argv,
    );
    const kind = this.kinds.get(args.leaseId);
    const request: CommandRequest = {
      argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
      env,
      ...(args.stdin === null ? {} : { stdin: args.stdin }),
      outputMaxBytes: args.limits.outputMaxBytes,
      streamsClosedMarker: `${marker}:streams-closed`,
      timeoutMs: args.limits.timeoutS * 1000,
      signal: args.signal,
      onExit: (): void => {
        invocation.state = "exited";
      },
      afterExit: async (): Promise<void> => {
        await this.cleanupAfterCommand(args.leaseId, kind, args.execId, args.signal.aborted);
      },
      onDrainTimeout: async (): Promise<void> => {
        await this.cleanupAfterCommand(args.leaseId, kind, args.execId, true);
      },
    };
    try {
      invocation.state = "launched";
      return await this.run(request);
    } catch (error) {
      if (invocation.state === "launched") invocation.state = "exited";
      return await this.handleExecFailure(error, args, kind);
    }
  }

  private validateSpawnArgs(args: SpawnInArgs): string {
    const cwd = containerCwd(args.cwd);
    // Resolving this path inside the isolation unit keeps symlink targets within the container boundary.
    const checked = ExecArgsSchema.safeParse({
      execId: args.execId,
      argv: args.argv,
      cwd: args.cwd,
      env: args.env,
      timeoutS: args.limits.timeoutS,
      outputMaxBytes: args.limits.outputMaxBytes,
    });
    if (!checked.success || !isAllowedCommandEnvironment(args.env, this.envAllowlist))
      throw new Error("invalid command environment or arguments");
    return cwd;
  }

  private async handleExecFailure(
    error: unknown,
    args: SpawnInArgs,
    kind: SandboxKind | undefined,
  ): Promise<never> {
    if (error instanceof Error && error.message.startsWith("slot must be retired:")) {
      this.retiredLeases.add(args.leaseId);
      throw error;
    }
    if (this.retiredLeases.has(args.leaseId)) throw error;
    if (kind === "check" || kind === "build") {
      await this.requireReap(args.leaseId);
    } else if (args.signal.aborted) {
      await this.requireProvenInvocationStop(args.leaseId, args.execId);
    }
    throw error;
  }

  async execUnit(args: SpawnInArgs): Promise<CommandResult> {
    return await this.spawnIn(args);
  }

  private async cleanupAfterCommand(
    leaseId: string,
    kind: SandboxKind | undefined,
    execId: string,
    stop: boolean,
  ): Promise<void> {
    if (kind === "check" || kind === "build") {
      await this.provenCleanup(leaseId, async (): Promise<void> => {
        await this.reap(leaseId);
      });
    } else if (stop) {
      await this.requireProvenInvocationStop(leaseId, execId);
    }
  }

  private async provenCleanup(leaseId: string, operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      this.retiredLeases.add(leaseId);
      const detail = error instanceof Error ? error.message : "unknown cleanup failure";
      throw new Error(`slot must be retired: command cleanup could not be proven: ${detail}`, {
        cause: error,
      });
    }
  }

  async killUnit(leaseId: string): Promise<boolean> {
    const removed = await this.remove(safeLeaseName(leaseId));
    if (removed.removed) {
      this.kinds.delete(leaseId);
      this.invocations.delete(leaseId);
      this.retiredLeases.delete(leaseId);
    }
    return removed.removed;
  }

  async releaseUnit(leaseId: string): Promise<void> {
    const removed = await this.remove(safeLeaseName(leaseId));
    if (!removed.removed)
      throw removed.error ?? new Error("slot must be retired: unit cleanup could not be proven");
    this.kinds.delete(leaseId);
    this.invocations.delete(leaseId);
    this.retiredLeases.delete(leaseId);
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

  /** Stops one invocation's process tree inside its lease. */
  async stopInvocation(leaseId: string, execId: string): Promise<InvocationStopResult> {
    const container = safeLeaseName(leaseId);
    assertValidExecId(execId);
    if (this.retiredLeases.has(leaseId))
      throw new Error("slot must be retired: lease cleanup could not be proven");
    const kind = this.kinds.get(leaseId);
    if (kind === "check" || kind === "build") throw new Error("lease requires whole-unit stop");
    const invocation = this.invocations.get(leaseId)?.get(execId);
    if (invocation === undefined) throw new Error("unknown exec id");
    if (invocation.state === "pending") {
      invocation.state = "cancelled";
      return "proven";
    }
    if (invocation.state === "cancelled") return "proven";
    return await this.scanInvocation(leaseId, container, execId, invocation);
  }

  private async scanInvocation(
    leaseId: string,
    container: string,
    execId: string,
    invocation: InvocationState,
  ): Promise<InvocationStopResult> {
    const deadline = Date.now() + TIMEOUT_MS.cleanup;
    try {
      while (Date.now() < deadline) {
        const stopped = await this.run(
          this.base(
            [
              "exec",
              "--user=1000:1000",
              container,
              "/bin/sh",
              "-c",
              invocationCleanupScript(),
              "cell-reap",
              invocationMarker(execId),
              "/proc",
              invocation.state === "launched" ? "require" : "",
            ],
            { timeoutMs: Math.max(deadline - Date.now(), 1), outputMaxBytes: 4096 },
          ),
        );
        if (stopped.code === 0 && !stopped.timedOut) return "proven";
        if (stopped.code !== 2 || stopped.timedOut)
          throw podmanFailure("Podman invocation cleanup", stopped);
        await Bun.sleep(Math.min(50, Math.max(deadline - Date.now(), 0)));
      }
      throw new Error("invocation marker did not become visible before cleanup deadline");
    } catch (error) {
      this.retiredLeases.add(leaseId);
      const detail = error instanceof Error ? error.message : "invocation stop failed";
      throw new Error(`slot must be retired: ${detail}`, { cause: error });
    }
  }

  private async requireProvenInvocationStop(leaseId: string, execId: string): Promise<void> {
    await this.provenCleanup(leaseId, async (): Promise<void> => {
      const stopped = await this.stopInvocation(leaseId, execId);
      if (stopped !== "proven") throw new Error("invocation stop could not be proven");
    });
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
      this.retiredLeases.add(leaseId);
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
