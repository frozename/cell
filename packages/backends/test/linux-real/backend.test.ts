import { type CommandResult, LinuxContainerBackend, type SpawnInArgs } from "@cell/backends";
import { expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 2, outputMaxBytes: 128 };

interface InspectedUnit {
  readonly Config: { readonly User: string; readonly Volumes?: Readonly<Record<string, unknown>> };
  readonly EffectiveCaps?: readonly string[] | null;
  readonly HostConfig: {
    readonly NetworkMode: string;
    readonly ReadonlyRootfs: boolean;
    readonly UsernsMode: string;
    readonly Memory: number;
    readonly PidsLimit: number;
    readonly NanoCpus?: number;
    readonly CpuQuota?: number;
    readonly CpuPeriod?: number;
  };
  readonly Mounts: readonly { readonly Destination: string }[];
}

async function podman(root: string, args: readonly string[]): Promise<string> {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("Linux service identity is unavailable");
  const child = Bun.spawn({
    cmd: [
      "/usr/bin/podman",
      "--root",
      join(root, "podman", "root"),
      "--runroot",
      `/run/user/${String(uid)}/cell-podman`,
      ...args,
    ],
    env: {
      HOME: join(root, "podman", "home"),
      XDG_CONFIG_HOME: join(root, "podman", "config"),
      CONTAINERS_CONF: join(root, "podman", "containers.conf"),
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: `/run/user/${String(uid)}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${String(uid)}/bus`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  if (code !== 0) throw new Error("Podman inspection command failed");
  return output;
}

function serviceIdentity(): { readonly uid: number; readonly gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined)
    throw new Error("Linux service identity is unavailable");
  return { uid, gid };
}

function request(leaseId: string, signal: AbortSignal = new AbortController().signal): SpawnInArgs {
  return {
    leaseId,
    argv: ["/bin/sh", "-c", "true"] as [string, ...string[]],
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal,
  };
}

async function exec(
  backend: LinuxContainerBackend,
  leaseId: string,
  argv: [string, ...string[]],
): Promise<CommandResult> {
  return await backend.execUnit({ ...request(leaseId), argv });
}

async function assertContainerIsolation(
  backend: LinuxContainerBackend,
  inspect: readonly InspectedUnit[],
): Promise<void> {
  expect(inspect[0]?.HostConfig.NetworkMode).toBe("none");
  expect(inspect[0]?.HostConfig.ReadonlyRootfs).toBe(true);
  expect(inspect[0]?.HostConfig.UsernsMode).toBe("private");
  expect(inspect[0]?.HostConfig.Memory).toBe(limits.memGiB * 1024 ** 3);
  expect(inspect[0]?.HostConfig.PidsLimit).toBe(limits.pids);
  expect(
    inspect[0]?.EffectiveCaps === undefined ||
      inspect[0].EffectiveCaps === null ||
      inspect[0].EffectiveCaps.length === 0,
  ).toBe(true);
  expect(inspect[0]?.Config.User).toBe("1000:1000");
  expect(inspect[0]?.Config.Volumes?.["/data"]).toBeDefined();
  expect(inspect[0]?.Mounts.some((mount) => mount.Destination === "/data")).toBe(false);
  expect((await exec(backend, "real", ["id", "-u"])).stdout).toEqual(
    new TextEncoder().encode("1000\n"),
  );
  const uidMap = await exec(backend, "real", ["cat", "/proc/self/uid_map"]);
  const mappings = new TextDecoder()
    .decode(uidMap.stdout)
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const appMapping = mappings.find(
    ([containerId, , size]) =>
      containerId !== undefined &&
      size !== undefined &&
      containerId <= 1000 &&
      containerId + size > 1000,
  );
  expect(appMapping).toBeDefined();
  expect((appMapping?.[1] ?? 0) + (1000 - (appMapping?.[0] ?? 0))).toBeGreaterThan(0);
  expect(mappings.some(([, parent, size]) => parent === 0 && (size ?? 0) > 0)).toBe(false);
  const route = await exec(backend, "real", ["cat", "/proc/net/route"]);
  expect(route.stdout.byteLength).toBeGreaterThan(0);
  expect(new TextDecoder().decode(route.stdout)).not.toContain("00000000");
  expect(
    (await exec(backend, "real", ["/bin/sh", "-c", "grep ' / / ro,' /proc/self/mountinfo"])).code,
  ).toBe(0);
  expect(
    (
      await exec(backend, "real", [
        "/bin/sh",
        "-c",
        "touch /workspace/writable /tmp/writable /home/sandbox/writable",
      ])
    ).code,
  ).toBe(0);
}

async function assertCheckReapingAndLimits(backend: LinuxContainerBackend): Promise<void> {
  const overflow = await exec(backend, "real", ["/bin/sh", "-c", "head -c 4096 /dev/zero"]);
  expect(overflow.stdout.byteLength).toBe(128);
  expect(overflow.outputLimitReached).toBe(true);
  const child = await exec(backend, "real", [
    "/bin/sh",
    "-c",
    "sleep 30 >/dev/null 2>&1 & echo $! > /workspace/check.pid; exit 0",
  ]);
  expect(child.code).toBe(0);
  expect(child.timedOut).toBe(false);
  const deadAfterReap = await exec(backend, "real", [
    "/bin/sh",
    "-c",
    "kill -0 $(cat /workspace/check.pid)",
  ]);
  expect(deadAfterReap.code).not.toBe(0);
  expect((await exec(backend, "real", ["sleep", "30"])).timedOut).toBe(true);
}

async function assertAbortReaping(backend: LinuxContainerBackend): Promise<void> {
  for (const kind of ["terminal", "scratch"] as const) {
    const leaseId = `abort-${kind}`;
    await backend.createUnit({ leaseId, kind, limits, image });
    await backend.startUnit(leaseId);
    await exec(backend, leaseId, [
      "/bin/sh",
      "-c",
      `sleep 30 >/dev/null 2>&1 & echo $! > /workspace/${kind}-previous.pid; exit 0`,
    ]);
    const abort = new AbortController();
    const abortedExec = backend.execUnit({
      ...request(leaseId, abort.signal),
      argv: [
        "/bin/sh",
        "-c",
        `for path in /tmp/cell-exec-*; do /bin/rm -f "$path"; /usr/bin/printf 1 > "$path"; done; sleep 30 >/dev/null 2>&1 & echo $! > /workspace/${kind}-current.pid; wait`,
      ],
    });
    setTimeout(() => {
      abort.abort();
    }, 500);
    await abortedExec;
    const priorSurvives = await exec(backend, leaseId, [
      "/bin/sh",
      "-c",
      `kill -0 $(cat /workspace/${kind}-previous.pid)`,
    ]);
    expect(priorSurvives.code).toBe(0);
    const invocationKilled = await exec(backend, leaseId, [
      "/bin/sh",
      "-c",
      `kill -0 $(cat /workspace/${kind}-current.pid)`,
    ]);
    expect(invocationKilled.code).not.toBe(0);
    await exec(backend, leaseId, [
      "/bin/sh",
      "-c",
      `kill -KILL $(cat /workspace/${kind}-previous.pid)`,
    ]);
    await backend.releaseUnit(leaseId);
  }
}

// Kills: the Linux backend stops enforcing the rootless Podman isolation and lifecycle guarantees on the real runner.
test("rootless Podman enforces isolation, reaping, abort, output, timeout, and workspace cleanup", async () => {
  const root = join(tmpdir(), "cell-podman-integration");
  const workspaceRoot = join(root, "workspaces");
  const dependencyRoot = join(root, "dependencies");
  const workspace = join(workspaceRoot, "real");
  const identity = serviceIdentity();
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(dependencyRoot, { recursive: true });
  const backend = new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot,
    imageAllowlist: [image],
    podmanPath: "/usr/bin/podman",
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: identity.uid,
    serviceGid: identity.gid,
    identityProvider: (): { readonly uid: number; readonly gid: number } => {
      return identity;
    },
    envAllowlist: [],
  });
  await mkdir(join(root, "podman", "home"), { recursive: true });
  await mkdir(join(root, "podman", "config"), { recursive: true });
  await writeFile(
    join(root, "podman", "containers.conf"),
    '[engine]\ncgroup_manager = "systemd"\n',
  );
  try {
    await podman(root, ["version"]);
    expect(await backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
    });
    await backend.createUnit({ leaseId: "real", kind: "check", limits, image });
    await backend.startUnit("real");
    const inspect = JSON.parse(await podman(root, ["inspect", "cell-real"])) as InspectedUnit[];
    await assertContainerIsolation(backend, inspect);
    await assertCheckReapingAndLimits(backend);
    await assertAbortReaping(backend);
    await backend.releaseUnit("real");
    const volumes = JSON.parse(
      await podman(root, ["volume", "ls", "--format", "json"]),
    ) as readonly unknown[];
    expect(volumes).toHaveLength(0);
    await backend.createUnit({ leaseId: "kill", kind: "terminal", limits, image });
    await backend.startUnit("kill");
    expect(await backend.killUnit("kill")).toBe(true);
    await backend.releaseUnit("kill");
    await backend.removeWorkspaceTree("real");
    expect(await Bun.file(workspace).exists()).toBe(false);
  } finally {
    await backend.releaseUnit("real").catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
