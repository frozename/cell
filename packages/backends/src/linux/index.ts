import type { Resources, SandboxKind } from "@cell/contract";
import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { ExecArgsSchema } from "@cell/contract";
import { readEnv, resolveRoot } from "@cell/executor";
import { isAbsolute, join, relative, sep } from "node:path";
import { getgid, getuid } from "node:process";

import { containerCwd, podmanCreateArgv } from "./paths.js";
import { type CommandRequest, type CommandResult, runPodmanProcess } from "./process.js";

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
  readonly envAllowlist: readonly string[];
  readonly assertWorkspacePathNoFollow?: (path: string, root: string) => Promise<void>;
}

export interface CreateUnitArgs {
  readonly leaseId: string;
  readonly kind: SandboxKind;
  readonly limits: Resources;
  readonly image: string;
  readonly workspace: string;
  readonly dependencies?: string;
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

interface PodmanInfo {
  readonly host?: {
    readonly security?: { readonly rootless?: boolean };
    readonly cgroupVersion?: string;
  };
  readonly store?: { readonly graphRoot?: string; readonly runRoot?: string };
}

interface Inspection {
  readonly Mounts?: readonly { readonly Destination?: string; readonly RW?: boolean }[];
  readonly Config?: { readonly User?: string };
  readonly EffectiveCaps?: readonly string[];
  readonly IdMappings?: { readonly UIDMap?: readonly IdMap[]; readonly GIDMap?: readonly IdMap[] };
  readonly HostConfig?: {
    readonly Binds?: readonly string[];
    readonly CapDrop?: readonly string[];
    readonly NetworkMode?: string;
    readonly UsernsMode?: string;
    readonly Privileged?: boolean;
    readonly SecurityOpt?: readonly string[];
    readonly User?: string;
    readonly ReadonlyRootfs?: boolean;
  };
}

const UNAVAILABLE = "Podman must be rootless with cgroup v2 and the configured storage root";
const RESERVED_ENV = new Set([
  "CONTAINER_HOST",
  "CONTAINERS_CONF",
  "CONTAINERS_CONF_OVERRIDE",
  "CONTAINERS_STORAGE_CONF",
  "DOCKER_HOST",
  "HOME",
  "PATH",
  "XDG_CONFIG_HOME",
]);

function text(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}
function mapsServiceIdentity(maps: readonly IdMap[] | undefined, serviceId: number): boolean {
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
        hostId + (1000 - containerId) !== serviceId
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
    if (container_id === undefined || host_id === undefined || size === undefined) return undefined;
    maps.push({ container_id, host_id, size });
  }
  return maps;
}

export async function assertWorkspacePathNoFollow(path: string, root: string): Promise<void> {
  if (!confinedPath(path, root)) throw new Error("workspace path must be beneath its root");
  const symlink = async (value: string): Promise<boolean> =>
    (await Bun.spawn({
      cmd: ["/bin/test", "-L", value],
      env: { PATH: "/usr/bin:/bin" },
      stdout: "ignore",
      stderr: "ignore",
    }).exited) === 0;
  const directory = async (value: string): Promise<boolean> =>
    (await Bun.spawn({
      cmd: ["/bin/test", "-d", value],
      env: { PATH: "/usr/bin:/bin" },
      stdout: "ignore",
      stderr: "ignore",
    }).exited) === 0;
  if ((await symlink(root)) || !(await directory(root)))
    throw new Error("workspace root must be a real directory");
  let current = root;
  for (const segment of relative(root, path).split(sep)) {
    current = join(current, segment);
    if (await symlink(current)) throw new Error("workspace path contains a symlink");
  }
}

function safeToRemove(code: number, stderr: Uint8Array): boolean {
  return code === 0 || /no such container|container .* not found/i.test(text(stderr));
}

function hasSafeRuntimeInfo(info: PodmanInfo, storageRoot: string, runRoot: string): boolean {
  return (
    info.host?.security?.rootless === true &&
    info.host.cgroupVersion === "v2" &&
    info.store?.graphRoot === storageRoot &&
    info.store.runRoot === runRoot
  );
}

function isDigestImage(image: string | undefined): image is string {
  return image !== undefined && !image.startsWith("-") && /^.+@sha256:[a-f0-9]{64}$/.test(image);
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
  private readonly assertWorkspacePathNoFollow: (path: string, root: string) => Promise<void>;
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
      ![options.home, options.configHome, options.containersConfig].every((path) =>
        confinedPath(path, this.root),
      )
    )
      throw new Error("Podman configuration paths must be beneath the state root");
    if (!isAbsolute(options.podmanPath)) throw new Error("Podman path must be absolute");
    this.workspaceRoot = options.workspaceRoot;
    this.dependencyRoot = options.dependencyRoot;
    this.images = new Set(options.imageAllowlist);
    this.podmanPath = options.podmanPath;
    this.childEnvironment = {
      HOME: options.home,
      XDG_CONFIG_HOME: options.configHome,
      CONTAINERS_CONF: options.containersConfig,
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
    // The workspace layer owns race-safe resolution after this component-wise no-follow check.
    this.assertWorkspacePathNoFollow =
      options.assertWorkspacePathNoFollow ?? assertWorkspacePathNoFollow;
    this.storageRoot = join(this.root, "podman", "root");
    this.runRoot = join(this.root, "podman", "runroot");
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
      if (result.code !== 0) return { available: false, detail: "Podman probe failed" };
      const info = parseJson(result.stdout) as PodmanInfo;
      if (!hasSafeRuntimeInfo(info, this.storageRoot, this.runRoot))
        return { available: false, detail: UNAVAILABLE };
      const probeImage = [...this.images][0];
      if (!isDigestImage(probeImage)) return { available: false, detail: UNAVAILABLE };
      const unit = "cell-probe";
      const probeWorkspace = join(this.root, "podman", "probe-workspace");
      const madeWorkspace = await Bun.spawn({
        cmd: ["/bin/mkdir", "-p", probeWorkspace],
        env: { PATH: "/usr/bin:/bin" },
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
      if (madeWorkspace !== 0) return { available: false, detail: UNAVAILABLE };
      const limits: Resources = {
        memGiB: 1,
        cpuPct: 100,
        pids: 32,
        timeoutS: 5,
        outputMaxBytes: 4096,
      };
      const created = await this.run(
        this.base(
          podmanCreateArgv({
            container: unit,
            image: probeImage,
            workspace: probeWorkspace,
            limits,
          }),
        ),
      );
      if (created.code !== 0) {
        await this.remove(unit);
        await this.removeProbeWorkspace(probeWorkspace);
        return { available: false, detail: UNAVAILABLE };
      }
      let inspectionSafe = false;
      try {
        const started = await this.run(this.base(["start", unit]));
        const inspected = await this.run(this.base(["inspect", unit]));
        const values = parseJson(inspected.stdout) as Inspection[];
        const config = values[0]?.HostConfig;
        const identity = this.identityProvider();
        const uidCheck = await this.run(this.base(["exec", unit, "cat", "/proc/self/uid_map"]));
        const gidCheck = await this.run(this.base(["exec", unit, "cat", "/proc/self/gid_map"]));
        const uidMap = uidCheck.code === 0 ? parseProcMap(text(uidCheck.stdout)) : undefined;
        const gidMap = gidCheck.code === 0 ? parseProcMap(text(gidCheck.stdout)) : undefined;
        const safe =
          identity.uid === this.serviceUid &&
          identity.gid === this.serviceGid &&
          started.code === 0 &&
          inspected.code === 0 &&
          config?.NetworkMode === "none" &&
          config.Privileged === false &&
          config.CapDrop?.includes("ALL") === true &&
          config.UsernsMode === "private" &&
          values[0]?.Config?.User === "1000:1000" &&
          values.length === 1 &&
          values[0].EffectiveCaps?.length === 0 &&
          config.Binds?.length === 1 &&
          config.ReadonlyRootfs === true &&
          values[0].Mounts?.some(
            (mount) => mount.Destination === "/workspace" && mount.RW === true,
          ) === true &&
          config.SecurityOpt?.some((option) => option.includes("no-new-privileges")) === true &&
          uidMap !== undefined &&
          gidMap !== undefined &&
          mapsServiceIdentity(uidMap, identity.uid) &&
          mapsServiceIdentity(gidMap, identity.gid);
        inspectionSafe = safe;
      } finally {
        inspectionSafe = inspectionSafe && (await this.remove(unit));
        inspectionSafe = inspectionSafe && (await this.removeProbeWorkspace(probeWorkspace));
      }
      if (!inspectionSafe) return { available: false, detail: UNAVAILABLE };
      return { available: true, detail: "rootless Podman with cgroup v2" };
    } catch {
      return { available: false, detail: UNAVAILABLE };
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
    if (!confinedPath(args.workspace, this.workspaceRoot))
      throw new Error("invalid workspace path");
    await this.assertWorkspacePathNoFollow(args.workspace, this.workspaceRoot);
    if (args.dependencies !== undefined) {
      if (!confinedPath(args.dependencies, this.dependencyRoot))
        throw new Error("invalid dependency path");
      await this.assertWorkspacePathNoFollow(args.dependencies, this.dependencyRoot);
    }
    const argv = podmanCreateArgv({
      container,
      image: args.image,
      workspace: args.workspace,
      limits: args.limits,
      ...(args.dependencies === undefined ? {} : { dependencies: args.dependencies }),
    });
    try {
      const created = await this.run(this.base(argv));
      if (created.code !== 0) throw new Error("could not create isolation unit");
      this.kinds.set(args.leaseId, args.kind);
    } catch (error) {
      if (!(await this.remove(container)))
        throw new Error("slot must be retired: unit cleanup could not be proven", { cause: error });
      throw error;
    }
  }

  async startUnit(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    try {
      const started = await this.run(this.base(["start", container]));
      if (started.code !== 0) throw new Error("could not start isolation unit");
    } catch (error) {
      const removed = await this.remove(container);
      if (!removed)
        throw new Error("slot must be retired: unit cleanup could not be proven", { cause: error });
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
    argv.push(container, ...args.argv);
    const kind = this.kinds.get(args.leaseId);
    const request: CommandRequest = {
      argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
      env,
      ...(args.stdin === null ? {} : { stdin: args.stdin }),
      timeoutMs: args.limits.timeoutS * 1000,
      outputMaxBytes: args.limits.outputMaxBytes,
      signal: args.signal,
      afterExit: async (): Promise<void> => {
        if (kind === "check" || kind === "build" || args.signal.aborted) {
          await this.reap(args.leaseId);
        }
      },
      onDrainTimeout: async (): Promise<void> => {
        await this.reap(args.leaseId);
      },
    };
    let result: CommandResult;
    try {
      result = await this.run(request);
    } catch (error) {
      if (kind === "check" || kind === "build" || args.signal.aborted)
        await this.requireReap(args.leaseId);
      throw error;
    }
    return result;
  }

  async execUnit(args: SpawnInArgs): Promise<CommandResult> {
    return await this.spawnIn(args);
  }

  async killUnit(leaseId: string): Promise<boolean> {
    const removed = await this.remove(safeLeaseName(leaseId));
    if (removed) this.kinds.delete(leaseId);
    return removed;
  }

  async releaseUnit(leaseId: string): Promise<void> {
    const removed = await this.killUnit(leaseId);
    if (!removed) throw new Error("slot must be retired: unit cleanup could not be proven");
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
    if (restarted.code !== 0)
      throw new Error("slot must be retired: lease processes could not be reaped");
  }

  async removeWorkspaceTree(path: string): Promise<void> {
    if (!confinedPath(path, this.workspaceRoot)) throw new Error("invalid workspace path");
    await this.assertWorkspacePathNoFollow(path, this.workspaceRoot);
    const removed = await this.run(
      this.base(["unshare", "/bin/rm", "-rf", "--", path], {
        timeoutMs: 30_000,
        outputMaxBytes: 4096,
      }),
    );
    if (removed.code !== 0) throw new Error("workspace tree could not be removed");
  }

  async cleanup(leaseId: string): Promise<void> {
    await this.releaseUnit(leaseId);
  }

  private async remove(container: string): Promise<boolean> {
    try {
      const removed = await this.run(
        this.base(["rm", "--force", "--volumes", "--time", "0", container], {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      return safeToRemove(removed.code, removed.stderr);
    } catch {
      return false;
    }
  }

  private async removeProbeWorkspace(path: string): Promise<boolean> {
    try {
      const removed = await this.run(
        this.base(["unshare", "/bin/rm", "-rf", "--", path], {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      return removed.code === 0;
    } catch {
      return false;
    }
  }

  private async requireReap(leaseId: string): Promise<void> {
    try {
      await this.reap(leaseId);
    } catch (error) {
      throw new Error("slot must be retired: lease processes could not be reaped", {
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
      assertWorkspacePathNoFollow,
    }),
  ];
}
