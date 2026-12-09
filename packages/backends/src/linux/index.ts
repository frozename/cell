import type { SandboxKind } from "@cell/contract";
import type {
  BackendProbe,
  IsolationBackend,
  IsolationChild,
  IsolationLeaseOptions,
  IsolationUnit,
} from "@cell/executor";

import { ExecArgsSchema } from "@cell/contract";
import { readEnv, resolveRoot } from "@cell/executor";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { getgid, getuid } from "node:process";

import type {
  CreateUnitArgs,
  InvocationStopResult,
  LinuxBackendOptions,
  SpawnInArgs,
} from "./types.js";

import { invocationCleanupScript } from "./cleanup.js";
import { INVOCATION_ENVIRONMENT_NAME, isAllowedCommandEnvironment } from "./environment.js";
import { EXEC_WRAPPER } from "./exec-wrapper.js";
import { containerCwd, podmanCreateArgv } from "./paths.js";
import { LinuxProbe } from "./probe.js";
import {
  type CommandRequest,
  type CommandResult,
  podmanFailure,
  runPodmanProcess,
  type StreamingCommandResult,
  streamPodmanProcess,
} from "./process.js";
import {
  assertValidExecId,
  confinedPath,
  isSystemdSliceName,
  makeWorkspaceDirectory,
  safeLeaseName,
  safeToRemove,
  safeVolumeSource,
  text,
} from "./validation.js";

export type { CommandRequest, CommandResult, StreamingCommandResult } from "./process.js";
export type {
  CreateUnitArgs,
  InvocationStopResult,
  LinuxBackendOptions,
  SpawnInArgs,
} from "./types.js";

export type LinuxBackendConfiguration = Partial<
  Omit<LinuxBackendOptions, "imageAllowlist" | "envAllowlist">
> &
  Pick<LinuxBackendOptions, "imageAllowlist" | "envAllowlist">;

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

type StreamSpawnArgs = Omit<SpawnInArgs, "stdin"> & {
  readonly stdin: SpawnInArgs["stdin"] | ReadableStream<Uint8Array>;
};
type StreamRequest = Parameters<typeof streamPodmanProcess>[0];

const TIMEOUT_MS = { management: 30_000, cleanup: 2_000 };
// The Podman watchdog is a backstop. The executor owns its deadline and the rc-124 trailer.
const EXECUTOR_WATCHDOG_GRACE_MS = 1_000;

function reapsAfterExec(kind: SandboxKind | undefined): boolean {
  return kind === "check" || kind === "build";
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
  private readonly cgroupParentSlice: string | undefined;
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
    if (options.cgroupParentSlice !== undefined && !isSystemdSliceName(options.cgroupParentSlice))
      throw new Error("cgroup parent must be a systemd slice name");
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
    this.cgroupParentSlice = options.cgroupParentSlice;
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
    return await new LinuxProbe({
      images: this.images,
      run: this.run,
      base: this.base.bind(this),
      storageRoot: this.storageRoot,
      runRoot: this.runRoot,
      idSource: this.idSource,
      workspaceRoot: this.workspaceRoot,
      dependencyRoot: this.dependencyRoot,
      cgroupParentSlice: this.cgroupParentSlice,
      identityProvider: this.identityProvider,
      serviceUid: this.serviceUid,
      serviceGid: this.serviceGid,
      probeInfoTimeoutMs: this.probeInfoTimeoutMs,
      remove: this.remove.bind(this),
      removeProbeWorkspace: this.removeProbeWorkspace.bind(this),
    }).probe();
  }

  async createLease(options: IsolationLeaseOptions): Promise<IsolationUnit> {
    const { leaseId, kind, limits, workspaceRoot } = options;
    if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== join(this.workspaceRoot, leaseId))
      throw new Error("lease workspace root does not match the configured workspace");
    const [image] = this.images;
    if (image === undefined) throw new Error("no images are allowlisted");
    await this.createUnit({ leaseId, kind, limits, image });
    try {
      await this.startUnit(leaseId);
    } catch (error) {
      await this.releaseFailedStart(leaseId, error);
      throw error;
    }
    return {
      spawn: async (spawnOptions): Promise<IsolationChild> => {
        const { stdout, stderr, exited } = await this.spawnInStream(
          { ...spawnOptions, leaseId },
          true,
        );
        return {
          stdout,
          stderr,
          exited: exited.then(({ rc, cpuS, peakRssKiB }) => ({ rc, cpuS, peakRssKiB })),
        };
      },
      kill: async (execId): Promise<void> => {
        await this.stopLeaseExec(leaseId, kind, execId);
      },
      cleanup: async (): Promise<void> => {
        await this.releaseUnit(leaseId);
      },
    };
  }

  private async releaseFailedStart(leaseId: string, startup: unknown): Promise<void> {
    try {
      await this.releaseUnit(leaseId);
    } catch (cleanup) {
      this.retiredLeases.add(leaseId);
      throw new AggregateError([startup, cleanup], "slot must be retired: failed lease release", {
        cause: cleanup,
      });
    }
  }

  private async stopLeaseExec(leaseId: string, kind: SandboxKind, execId?: string): Promise<void> {
    if (reapsAfterExec(kind)) {
      await this.requireReap(leaseId);
    } else if (execId !== undefined) {
      await this.requireProvenInvocationStop(leaseId, execId);
    } else if (!(await this.killUnit(leaseId))) {
      this.retiredLeases.add(leaseId);
      throw new Error("slot must be retired: unit removal could not be proven");
    }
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
      cgroupParent: this.cgroupParentSlice,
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
    const execution = await this.executionRequest(args);
    try {
      return await this.run({
        ...execution.request,
        ...(args.stdin === null ? {} : { stdin: args.stdin }),
      });
    } catch (error) {
      if (execution.invocation.state === "launched") execution.invocation.state = "exited";
      return await this.handleExecFailure(error, args, execution.kind);
    }
  }

  async spawnInStream(
    args: StreamSpawnArgs,
    executorManaged = false,
  ): Promise<StreamingCommandResult> {
    const execution = await this.executionRequest(args, executorManaged);
    if (executorManaged && args.signal.aborted) {
      execution.invocation.state = "cancelled";
      throw new Error("invocation cancelled before launch");
    }
    try {
      const result = streamPodmanProcess({
        ...execution.request,
        ...(args.stdin === null ? {} : { stdin: args.stdin }),
      });
      if (executorManaged) return result;
      return {
        ...result,
        exited: result.exited.catch(async (error: unknown): Promise<never> => {
          return await this.handleExecFailure(error, args, execution.kind);
        }),
      };
    } catch (error) {
      if (execution.invocation.state === "launched") execution.invocation.state = "exited";
      if (executorManaged) throw error;
      return await this.handleExecFailure(error, args, execution.kind);
    }
  }

  private executionCleanup(
    args: StreamSpawnArgs,
    kind: SandboxKind | undefined,
    executorManaged: boolean,
  ): Pick<StreamRequest, "signal" | "afterExit" | "onDrainTimeout" | "onTimeout"> {
    const stop = async (required: boolean): Promise<void> => {
      await this.cleanupAfterCommand(args.leaseId, kind, args.execId, required);
    };
    if (executorManaged) {
      // runExec must prove the stop itself. Aborting the Podman client could race the stop scan.
      return {
        onTimeout: async (): Promise<void> => {
          if (!args.signal.aborted) await stop(true);
        },
      };
    }
    return {
      signal: args.signal,
      afterExit: async (): Promise<void> => {
        await stop(args.signal.aborted);
      },
      onDrainTimeout: async (): Promise<void> => {
        await stop(true);
      },
    };
  }

  private async executionRequest(
    args: StreamSpawnArgs,
    executorManaged = false,
  ): Promise<{
    readonly request: Omit<StreamRequest, "stdin">;
    readonly kind: SandboxKind | undefined;
    readonly invocation: InvocationState;
  }> {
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
    const metricsMarker = `cell-metrics-${randomUUID()}`;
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
      metricsMarker,
      ...args.argv,
    );
    const kind = this.kinds.get(args.leaseId);
    invocation.state = "launched";
    return {
      kind,
      invocation,
      request: {
        argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
        env,
        // Clipping here would hide bytes that runExec needs to classify stderr prefixes.
        outputMaxBytes: executorManaged ? Number.POSITIVE_INFINITY : args.limits.outputMaxBytes,
        streamsClosedMarker: `${metricsMarker}:streams-closed`,
        metricsMarker,
        timeoutMs: args.limits.timeoutS * 1000 + (executorManaged ? EXECUTOR_WATCHDOG_GRACE_MS : 0),
        ...this.executionCleanup(args, kind, executorManaged),
        onExit: (): void => {
          invocation.state = "exited";
        },
      },
    };
  }

  private validateSpawnArgs(args: StreamSpawnArgs): string {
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
    args: StreamSpawnArgs,
    kind: SandboxKind | undefined,
  ): Promise<never> {
    if (error instanceof Error && error.message.startsWith("slot must be retired:")) {
      this.retiredLeases.add(args.leaseId);
      throw error;
    }
    if (this.retiredLeases.has(args.leaseId)) throw error;
    if (reapsAfterExec(kind)) {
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
    if (reapsAfterExec(kind)) {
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
    if (reapsAfterExec(kind)) throw new Error("lease requires whole-unit stop");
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
export function linuxBackends(options: LinuxBackendConfiguration): readonly IsolationBackend[] {
  const root = options.root ?? readEnv("CELL_ROOT") ?? resolveRoot();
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
      ...options,
      root,
      workspaceRoot: options.workspaceRoot ?? join(root, "workspaces"),
      dependencyRoot: options.dependencyRoot ?? join(root, "dependencies"),
      podmanPath: options.podmanPath ?? "/usr/bin/podman",
      home: options.home ?? join(root, "podman", "home"),
      configHome: options.configHome ?? join(root, "podman", "config"),
      containersConfig: options.containersConfig ?? join(root, "podman", "containers.conf"),
      serviceUid: options.serviceUid ?? serviceIdentity.uid,
      serviceGid: options.serviceGid ?? serviceIdentity.gid,
      identityProvider: options.identityProvider ?? identityProvider,
    }),
  ];
}
