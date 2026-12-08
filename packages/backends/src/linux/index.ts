import type { Resources, SandboxKind } from "@cell/contract";
import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { readEnv, resolveRoot } from "@cell/executor";
import { isAbsolute, join, resolve } from "node:path";

export interface CommandRequest {
  readonly argv: readonly string[];
  readonly stdin?: string;
  readonly signal?: AbortSignal;
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface LinuxBackendOptions {
  readonly root?: string;
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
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
  readonly stdin: string | null;
  readonly limits: Resources;
  readonly signal: AbortSignal;
}

interface PodmanInfo {
  readonly host?: {
    readonly security?: { readonly rootless?: boolean };
    readonly cgroupVersion?: string;
    readonly idMappings?: {
      readonly uidmap?: readonly { readonly hostId?: number; readonly host_id?: number }[];
    };
  };
  readonly store?: { readonly graphRoot?: string; readonly runRoot?: string };
}

const UNAVAILABLE = "Podman must be rootless with cgroup v2 and the configured storage root";
const IMAGE_COMMAND = ["sleep", "infinity"];

async function runPodman(request: CommandRequest): Promise<CommandResult> {
  const child = Bun.spawn({
    cmd: [...request.argv],
    stdin: request.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  if (request.stdin !== undefined) {
    const stdin = child.stdin;
    if (stdin === undefined) {
      throw new Error("Podman stdin pipe unavailable");
    }
    await stdin.write(request.stdin);
    await stdin.end();
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

function isSubordinateUidMap(info: PodmanInfo): boolean {
  return (info.host?.idMappings?.uidmap ?? []).some(
    (mapping) => (mapping.hostId ?? mapping.host_id ?? 0) >= 100_000,
  );
}

function safeLeaseName(leaseId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(leaseId)) {
    throw new Error("invalid lease id");
  }
  return `cell-${leaseId}`;
}

function assertWorkspacePath(path: string): void {
  if (!isAbsolute(path) || path.includes(":") || path.includes(",")) {
    throw new Error("invalid host mount path");
  }
}

function containerCwd(cwd: string): string {
  if (cwd === ".") {
    return "/workspace";
  }
  if (
    cwd.startsWith("/") ||
    cwd.includes("\\") ||
    cwd.split("/").some((part) => part === ".." || part === "")
  ) {
    throw new Error("invalid workspace cwd");
  }
  return `/workspace/${cwd}`;
}

/** Rootless Podman backend with one fresh container per lease. */
export class LinuxContainerBackend implements IsolationBackend {
  readonly flavour = "linux-container" as const;
  private readonly root: string;
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly storageRoot: string;
  private readonly runRoot: string;

  constructor(options: LinuxBackendOptions = {}) {
    const configuredRoot = readEnv("CELL_ROOT");
    this.root = resolve(options.root ?? configuredRoot ?? resolveRoot());
    this.storageRoot = join(this.root, "podman", "root");
    this.runRoot = join(this.root, "podman", "runroot");
    this.run = options.run ?? runPodman;
  }

  private base(argv: readonly string[]): string[] {
    return ["podman", "--root", this.storageRoot, "--runroot", this.runRoot, ...argv];
  }

  async probe(): Promise<BackendProbe> {
    try {
      const result = await this.run({ argv: this.base(["info", "--format", "json"]) });
      if (result.code !== 0) {
        return { available: false, detail: "Podman probe failed" };
      }
      const info: unknown = JSON.parse(result.stdout);
      if (typeof info !== "object" || info === null || !("host" in info) || !("store" in info)) {
        return { available: false, detail: UNAVAILABLE };
      }
      const podmanInfo = info as PodmanInfo;
      const valid =
        podmanInfo.host?.security?.rootless === true &&
        podmanInfo.host.cgroupVersion === "v2" &&
        podmanInfo.store?.graphRoot === this.storageRoot &&
        podmanInfo.store.runRoot === this.runRoot &&
        isSubordinateUidMap(podmanInfo);
      return valid
        ? { available: true, detail: "rootless Podman with cgroup v2" }
        : { available: false, detail: UNAVAILABLE };
    } catch {
      return { available: false, detail: UNAVAILABLE };
    }
  }

  async createUnit(args: CreateUnitArgs): Promise<void> {
    const container = safeLeaseName(args.leaseId);
    if (
      !["check", "build", "terminal", "scratch"].includes(args.kind) ||
      (args.runtimeNetwork !== undefined && args.runtimeNetwork !== "none")
    ) {
      throw new Error("unsupported sandbox policy");
    }
    assertWorkspacePath(args.workspace);
    if (args.dependencies !== undefined) {
      assertWorkspacePath(args.dependencies);
    }
    const memory = `${String(args.limits.memGiB)}g`;
    const cpus = String(args.limits.cpuPct / 100);
    const argv = this.base([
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
      memory,
      "--cpus",
      cpus,
      "--userns=auto",
      "--user=1000:1000",
      "--volume",
      `${args.workspace}:/workspace:rw,U`,
    ]);
    if (args.dependencies !== undefined) {
      argv.push("--volume", `${args.dependencies}:/workspace/node_modules:ro`);
    }
    argv.push("--workdir", "/workspace", args.image, ...IMAGE_COMMAND);
    const created = await this.run({ argv });
    if (created.code !== 0) {
      throw new Error("could not create isolation unit");
    }
    const started = await this.run({ argv: this.base(["start", container]) });
    if (started.code !== 0) {
      await this.killUnit(args.leaseId);
      throw new Error("could not start isolation unit");
    }
  }

  async spawnIn(args: SpawnInArgs): Promise<CommandResult> {
    const container = safeLeaseName(args.leaseId);
    const argv = this.base(["exec", "--user=1000:1000", "--workdir", containerCwd(args.cwd)]);
    for (const [key, value] of Object.entries(args.env).sort(([a], [b]) => a.localeCompare(b))) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes("\0")) {
        throw new Error("invalid command environment");
      }
      argv.push("--env", `${key}=${value}`);
    }
    argv.push(container, ...args.argv);
    let cancellation: Promise<void> | undefined;
    const onAbort = (): void => {
      cancellation = this.killUnit(args.leaseId);
    };
    args.signal.addEventListener("abort", onAbort, { once: true });
    if (args.signal.aborted) {
      onAbort();
    }
    try {
      return await this.run({ argv, stdin: args.stdin ?? "", signal: args.signal });
    } finally {
      args.signal.removeEventListener("abort", onAbort);
      if (cancellation !== undefined) {
        await cancellation;
      }
    }
  }

  async killUnit(leaseId: string): Promise<void> {
    const result = await this.run({ argv: this.base(["rm", "--force", safeLeaseName(leaseId)]) });
    if (result.code !== 0) {
      throw new Error("could not remove isolation unit");
    }
  }

  async cleanup(leaseId: string): Promise<void> {
    await this.killUnit(leaseId);
  }
}

/** Backend exposed by the Linux platform dispatch. */
export function linuxBackends(): readonly IsolationBackend[] {
  return [new LinuxContainerBackend()];
}
