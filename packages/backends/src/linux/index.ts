import type { Resources, SandboxKind } from "@cell/contract";
import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { ExecArgsSchema } from "@cell/contract";
import { readEnv, resolveRoot } from "@cell/executor";
import { isAbsolute, join, relative, sep } from "node:path";

import { containerCwd } from "./paths.js";

export interface CommandRequest {
  readonly argv: readonly string[];
  readonly stdin?: Uint8Array;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly outputMaxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly timedOut: boolean;
  readonly outputLimitReached: boolean;
}

export interface ProcessHandle {
  readonly stdin?: { write(bytes: Uint8Array): Promise<number>; end(): Promise<void> };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}

export interface ProcessLaunchRequest {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly stdinMode: "ignore" | "pipe";
  readonly signal?: AbortSignal;
}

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
  readonly envAllowlist: readonly string[];
  readonly assertWorkspacePathNoFollow: (path: string, root: string) => void;
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
  readonly spawn?: (request: ProcessLaunchRequest) => ProcessHandle;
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
    readonly idMappings?: {
      readonly uidmap?: readonly IdMap[];
      readonly gidmap?: readonly IdMap[];
    };
  };
  readonly store?: { readonly graphRoot?: string; readonly runRoot?: string };
}

interface Inspection {
  readonly Mounts?: readonly unknown[];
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
const DEFAULT_OUTPUT_MAX = 1_048_576;
const OUTPUT_DRAIN_GRACE_MS = 50;
const IMAGE_COMMAND = ["sleep", "infinity"];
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

async function collect(
  stream: ReadableStream<Uint8Array>,
  state: { chunks: Uint8Array[] },
  budget: { count: number; cap: number; hit: boolean },
): Promise<void> {
  const reader = stream.getReader();
  try {
    let done = false;
    while (!done) {
      const read = await reader.read();
      if (read.done) {
        done = true;
        continue;
      }
      const value = read.value;
      const remaining = Math.max(budget.cap - budget.count, 0);
      const accepted = value.slice(0, remaining);
      if (accepted.byteLength > 0) {
        state.chunks.push(accepted);
        budget.count += accepted.byteLength;
      }
      if (value.byteLength > remaining || budget.count === budget.cap) budget.hit = true;
    }
  } finally {
    reader.releaseLock();
  }
}

function joinBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function runProcess(
  request: CommandRequest,
  spawn: (request: CommandRequest) => ProcessHandle,
): Promise<CommandResult> {
  const child = spawn(request);
  const cap = request.outputMaxBytes ?? DEFAULT_OUTPUT_MAX;
  const output = { chunks: [] as Uint8Array[] };
  const error = { chunks: [] as Uint8Array[] };
  const budget = { count: 0, cap, hit: false };
  const timeout = { occurred: false };
  const outputDrain = collect(child.stdout, output, budget).catch(() => undefined);
  const errorDrain = collect(child.stderr, error, budget).catch(() => undefined);
  const input = async (): Promise<void> => {
    if (request.stdin === undefined) return;
    if (child.stdin === undefined) throw new Error("Podman stdin pipe unavailable");
    let offset = 0;
    while (offset < request.stdin.byteLength) {
      const written = await child.stdin.write(request.stdin.slice(offset));
      offset += written;
    }
    await child.stdin.end();
  };
  const inputTask = input();
  const exited = Promise.all([child.exited, inputTask]).then(([code]) => ({ code }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<{ code: number }>((resolve) => {
    if (request.timeoutMs === undefined) return;
    timer = setTimeout(() => {
      timeout.occurred = true;
      child.kill();
      resolve({ code: 124 });
    }, request.timeoutMs);
  });
  try {
    const outcome = await (request.timeoutMs === undefined
      ? exited
      : Promise.race([exited, timedOut]));
    if (!timeout.occurred) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([outputDrain, errorDrain]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, OUTPUT_DRAIN_GRACE_MS);
        }),
      ]);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
    }
    const stdout = joinBytes(output.chunks);
    const stderr = joinBytes(error.chunks);
    return {
      code: timeout.occurred ? 124 : outcome.code,
      stdout,
      stderr,
      timedOut: timeout.occurred,
      outputLimitReached: budget.hit,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function bunSpawn(
  request: CommandRequest,
  spawn: (request: ProcessLaunchRequest) => ProcessHandle,
): ProcessHandle {
  if (request.argv.length === 0 || !isAbsolute(request.argv[0] ?? ""))
    throw new Error("Podman path must be absolute");
  return spawn({
    argv: [...request.argv],
    env: { ...request.env },
    stdinMode: request.stdin === undefined ? "ignore" : "pipe",
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
}

function bunProcess(request: ProcessLaunchRequest): ProcessHandle {
  const child = Bun.spawn({
    cmd: [...request.argv],
    env: { ...request.env },
    stdin: request.stdinMode,
    stdout: "pipe",
    stderr: "pipe",
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  const input = child.stdin;
  return {
    ...(input === undefined
      ? {}
      : {
          stdin: {
            write: async (value: Uint8Array): Promise<number> => await input.write(value),
            end: async (): Promise<void> => {
              await input.end();
            },
          },
        }),
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    kill: (): void => {
      child.kill();
    },
  };
}

function isSubordinateMap(info: PodmanInfo, serviceUid: number): boolean {
  const uid = info.host?.idMappings?.uidmap ?? [];
  const gid = info.host?.idMappings?.gidmap ?? [];
  const covers = (maps: readonly IdMap[]): boolean =>
    maps.some((mapping) => {
      const containerId = mapping.container_id;
      const hostId = mapping.host_id;
      const size = mapping.size;
      return (
        containerId !== undefined &&
        hostId !== undefined &&
        size !== undefined &&
        containerId > 0 &&
        containerId <= 1000 &&
        containerId + size > 1000 &&
        hostId > 0 &&
        hostId + (1000 - containerId) !== serviceUid
      );
    });
  return covers(uid) && covers(gid);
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

function safeToRemove(code: number, stderr: Uint8Array): boolean {
  return code === 0 || /no such container|container .* not found/i.test(text(stderr));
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
  private readonly envAllowlist: ReadonlySet<string>;
  private readonly assertWorkspacePathNoFollow: (path: string, root: string) => void;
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
    this.envAllowlist = new Set(options.envAllowlist);
    if (
      options.envAllowlist.some(
        (key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || RESERVED_ENV.has(key),
      )
    )
      throw new Error("invalid command environment allowlist");
    // Lexical checks cannot close a symlink race; the workspace layer owns no-follow resolution.
    this.assertWorkspacePathNoFollow = options.assertWorkspacePathNoFollow;
    this.storageRoot = join(this.root, "podman", "root");
    this.runRoot = join(this.root, "podman", "runroot");
    const spawn = options.spawn ?? bunProcess;
    this.run =
      options.run ??
      ((request): Promise<CommandResult> =>
        runProcess(request, (command) => bunSpawn(command, spawn)));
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
      const valid =
        info.host?.security?.rootless === true &&
        info.host.cgroupVersion === "v2" &&
        info.store?.graphRoot === this.storageRoot &&
        info.store.runRoot === this.runRoot &&
        isSubordinateMap(info, this.serviceUid);
      if (!valid) return { available: false, detail: UNAVAILABLE };
      const probeImage = [...this.images][0];
      if (
        probeImage === undefined ||
        probeImage.startsWith("-") ||
        !/^.+@sha256:[a-f0-9]{64}$/.test(probeImage)
      )
        return { available: false, detail: UNAVAILABLE };
      const unit = "cell-probe";
      const created = await this.run(
        this.base([
          "create",
          "--name",
          unit,
          "--network=none",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--userns=auto",
          "--user=1000:1000",
          "--",
          probeImage,
          ...IMAGE_COMMAND,
        ]),
      );
      if (created.code !== 0) return { available: false, detail: UNAVAILABLE };
      let inspectionSafe = false;
      try {
        const inspected = await this.run(this.base(["inspect", unit]));
        const values = parseJson(inspected.stdout) as Inspection[];
        const config = values[0]?.HostConfig;
        const safe =
          inspected.code === 0 &&
          config?.NetworkMode === "none" &&
          config.Privileged === false &&
          config.CapDrop?.includes("ALL") === true &&
          config.UsernsMode === "auto" &&
          config.User === "1000:1000" &&
          config.Binds?.length === 0 &&
          config.ReadonlyRootfs === true &&
          values[0]?.Mounts?.length === 0 &&
          config.SecurityOpt?.includes("no-new-privileges") === true;
        inspectionSafe = safe;
      } finally {
        inspectionSafe = inspectionSafe && (await this.remove(unit));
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
    this.assertWorkspacePathNoFollow(args.workspace, this.workspaceRoot);
    if (args.dependencies !== undefined) {
      if (!confinedPath(args.dependencies, this.dependencyRoot))
        throw new Error("invalid dependency path");
      this.assertWorkspacePathNoFollow(args.dependencies, this.dependencyRoot);
    }
    const argv = [
      "create",
      "--name",
      container,
      "--network=none",
      "--pull=never",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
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
      `${args.workspace}:/workspace:rw,nosuid,nodev`,
    ];
    if (args.dependencies !== undefined)
      argv.push("--volume", `${args.dependencies}:/workspace/node_modules:ro,nosuid,nodev`);
    argv.push("--workdir", "/workspace", "--", args.image, ...IMAGE_COMMAND);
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
    const request: CommandRequest = {
      argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
      env,
      ...(args.stdin === null ? {} : { stdin: args.stdin }),
      timeoutMs: args.limits.timeoutS * 1000,
      outputMaxBytes: args.limits.outputMaxBytes,
      signal: args.signal,
    };
    const kind = this.kinds.get(args.leaseId);
    let result: CommandResult;
    try {
      result = await this.run(request);
    } catch (error) {
      if (kind === "check" || kind === "build" || args.signal.aborted)
        await this.requireKill(args.leaseId);
      throw error;
    }
    if (kind === "check" || kind === "build" || result.timedOut)
      await this.requireKill(args.leaseId);
    return result;
  }

  async execUnit(args: SpawnInArgs): Promise<CommandResult> {
    return await this.spawnIn(args);
  }

  async killUnit(leaseId: string): Promise<boolean> {
    return await this.remove(safeLeaseName(leaseId));
  }

  async releaseUnit(leaseId: string): Promise<void> {
    const removed = await this.killUnit(leaseId);
    if (!removed) throw new Error("slot must be retired: unit cleanup could not be proven");
    this.kinds.delete(leaseId);
  }

  async cleanup(leaseId: string): Promise<void> {
    await this.releaseUnit(leaseId);
  }

  private async remove(container: string): Promise<boolean> {
    try {
      const removed = await this.run(
        this.base(["rm", "--force", container], { timeoutMs: 10_000, outputMaxBytes: 4096 }),
      );
      return safeToRemove(removed.code, removed.stderr);
    } catch {
      return false;
    }
  }

  private async requireKill(leaseId: string): Promise<void> {
    if (!(await this.killUnit(leaseId)))
      throw new Error("slot must be retired: unit cleanup could not be proven");
    this.kinds.delete(leaseId);
  }
}

/** Backend exposed by the Linux platform dispatch. */
export function linuxBackends(options?: LinuxBackendOptions): readonly IsolationBackend[] {
  if (options !== undefined) return [new LinuxContainerBackend(options)];
  const root = readEnv("CELL_ROOT") ?? resolveRoot();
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
      serviceUid: 0,
      envAllowlist: [],
      assertWorkspacePathNoFollow: (path: string, pathRoot: string): void => {
        if (!confinedPath(path, pathRoot))
          throw new Error("workspace no-follow resolver is required");
      },
    }),
  ];
}
