import type { CommandResult, SpawnInArgs } from "@cell/backends";

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 2, outputMaxBytes: 128 };
const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const storageRoot = join(root, "podman", "root");
const identity = serviceIdentity();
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
  identityProvider: (): { readonly uid: number; readonly gid: number } => identity,
  // An explicitly empty env allowlist is a valid deny-all policy, not an unconfigured backend.
  envAllowlist: ["CI"],
});
const leases = new Set<string>();

interface InspectedUnit {
  readonly Config: { readonly User: string };
  readonly EffectiveCaps?: readonly string[] | null;
  readonly HostConfig: {
    readonly NetworkMode: string;
    readonly ReadonlyRootfs: boolean;
    readonly UsernsMode: string;
    readonly Memory: number;
    readonly PidsLimit: number;
  };
  readonly Mounts: readonly { readonly Destination: string }[];
}

interface InspectedImage {
  readonly Config: { readonly Volumes?: Readonly<Record<string, unknown>> };
}

async function podman(args: readonly string[]): Promise<string> {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("Linux service identity is unavailable");
  const child = Bun.spawn({
    cmd: [
      "/usr/bin/podman",
      "--root",
      storageRoot,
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
  const [output, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(`Podman command failed (${String(code)}): ${stderr.slice(0, 4096)}`);
  return output;
}

function serviceIdentity(): { readonly uid: number; readonly gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined)
    throw new Error("Linux service identity is unavailable");
  return { uid, gid };
}

function request(
  leaseId: string,
  execId: string,
  signal: AbortSignal = new AbortController().signal,
): SpawnInArgs {
  return {
    leaseId,
    execId,
    argv: ["/bin/sh", "-c", "true"] as [string, ...string[]],
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal,
  };
}

let invocationCount = 0;

async function exec(
  leaseId: string,
  argv: [string, ...string[]],
  signal?: AbortSignal,
): Promise<CommandResult> {
  invocationCount += 1;
  const execId = `inv-${String(invocationCount)}`;
  return await backend.execUnit({ ...request(leaseId, execId, signal), argv });
}

async function startLease(
  leaseId: string,
  kind: "check" | "build" | "terminal" | "scratch",
): Promise<void> {
  leases.add(leaseId);
  await backend.createUnit({ leaseId, kind, limits, image });
  await backend.startUnit(leaseId);
}

function reportCleanupFailure(operation: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`Podman integration cleanup ${operation} failed: ${detail}`);
}

beforeAll(async () => {
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(dependencyRoot, { recursive: true });
  await mkdir(join(root, "podman", "home"), { recursive: true });
  await mkdir(join(root, "podman", "config"), { recursive: true });
  await writeFile(
    join(root, "podman", "containers.conf"),
    '[engine]\ncgroup_manager = "systemd"\n',
  );
});

afterAll(async () => {
  for (const leaseId of leases) {
    try {
      await backend.releaseUnit(leaseId);
    } catch (error) {
      reportCleanupFailure(`release ${leaseId}`, error);
    }
  }
  for (const leaseId of leases) {
    try {
      await backend.removeWorkspaceTree(leaseId);
    } catch (error) {
      reportCleanupFailure(`workspace ${leaseId}`, error);
    }
  }
  try {
    await podman(["system", "reset", "--force"]);
  } catch (error) {
    reportCleanupFailure("storage reset", error);
  }
  try {
    await rm(root, { recursive: true, force: true });
  } catch (error) {
    reportCleanupFailure("plain directories", error);
  }
}, 120_000);

// Kills: the Linux backend reports a false Podman probe as a generic failure without its reason.
test("rootless Podman probe reports availability and its failure reason", async () => {
  await podman(["version"]);
  const probe = await backend.probe();
  expect(probe.available, probe.detail).toBe(true);
  expect(probe.detail).toBe("rootless Podman with cgroup v2");
}, 60_000);

// Kills: the Linux backend fails to create, start, or execute in a fresh rootless unit.
test("rootless Podman creates, starts, and executes a unit", async () => {
  await startLease("exec", "check");
  expect((await exec("exec", ["/bin/printf", "ready"])).stdout).toEqual(
    new TextEncoder().encode("ready"),
  );
}, 60_000);

// Kills: the production exec wrapper redirects Podman inline stdin away from the user command.
test("rootless Podman forwards inline stdin through the production wrapper", async () => {
  await startLease("stdin", "terminal");
  const payload = new TextEncoder().encode("first line\nsecond line\nlast line\n");
  const result = await backend.execUnit({
    ...request("stdin", "stdin-inv"),
    argv: ["/bin/cat"],
    stdin: payload,
  });
  expect(result.stdout).toEqual(payload);
  expect(result.code).toBe(0);
}, 60_000);

// Kills: real Podman buffers interleaved child output or fails to report cgroup CPU usage.
test("rootless Podman streams more than one MiB of interleaved output with CPU accounting", async () => {
  const leaseId = "streaming";
  const streamLimits = { ...limits, timeoutS: 10, outputMaxBytes: 1_500_000 };
  await startLease(leaseId, "terminal");
  const stream = await backend.spawnInStream({
    ...request(leaseId, "streaming-inv"),
    argv: [
      "/bin/sh",
      "-c",
      'yes o | head -c 600000 & yes e | head -c 600000 >&2 & i=0; while [ "$i" -lt 200000 ]; do i=$((i + 1)); done; wait',
    ],
    limits: streamLimits,
  });
  const [stdout, stderr, result] = await Promise.all([
    new Response(stream.stdout).arrayBuffer(),
    new Response(stream.stderr).arrayBuffer(),
    stream.exited,
  ]);
  expect(stdout.byteLength + stderr.byteLength).toBeGreaterThan(1_048_576);
  expect(stdout.byteLength).toBeGreaterThan(500_000);
  expect(stderr.byteLength).toBeGreaterThan(500_000);
  expect(result.rc).toBe(0);
  expect(result.cpuS).toBeGreaterThan(0);
}, 60_000);

// Kills: Podman inspection accepts an unsafe user namespace, writable root, network, or image volume.
test("rootless Podman inspection reports the configured isolation facts", async () => {
  await startLease("isolation", "check");
  const inspect = JSON.parse(await podman(["inspect", "cell-isolation"])) as InspectedUnit[];
  expect(inspect).toHaveLength(1);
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
  const imageInspection = JSON.parse(await podman(["image", "inspect", image])) as InspectedImage[];
  expect(imageInspection[0]?.Config.Volumes?.["/data"]).toBeDefined();
  expect(inspect[0]?.Mounts.some((mount) => mount.Destination === "/data")).toBe(false);
  expect((await exec("isolation", ["id", "-u"])).stdout).toEqual(
    new TextEncoder().encode("1000\n"),
  );
  const uidMap = await exec("isolation", ["cat", "/proc/self/uid_map"]);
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
  const route = await exec("isolation", ["cat", "/proc/net/route"]);
  expect(route.stdout.byteLength).toBeGreaterThan(0);
  expect(new TextDecoder().decode(route.stdout)).not.toContain("00000000");
  expect(
    (await exec("isolation", ["/bin/sh", "-c", "grep ' / / ro,' /proc/self/mountinfo"])).code,
  ).toBe(0);
  expect(
    (
      await exec("isolation", [
        "/bin/sh",
        "-c",
        "touch /workspace/writable /tmp/writable /home/sandbox/writable",
      ])
    ).code,
  ).toBe(0);
}, 60_000);

// Kills: check and build executions leave background processes alive after their result returns.
test("check and build executions reap background processes", async () => {
  for (const kind of ["check", "build"] as const) {
    const leaseId = `reap-${kind}`;
    await startLease(leaseId, kind);
    const child = await exec(leaseId, [
      "/bin/sh",
      "-c",
      "sleep 30 >/dev/null 2>&1 & echo $! > /workspace/child.pid; exit 0",
    ]);
    expect(child.code).toBe(0);
    expect(child.timedOut).toBe(false);
    const deadAfterReap = await exec(leaseId, [
      "/bin/sh",
      "-c",
      "kill -0 $(cat /workspace/child.pid)",
    ]);
    expect(deadAfterReap.code).not.toBe(0);
  }
}, 60_000);

// Kills: terminal abort kills an earlier background process instead of only the aborted invocation.
test("terminal and scratch abort preserve earlier background work", async () => {
  for (const kind of ["terminal", "scratch"] as const) {
    const leaseId = `abort-${kind}`;
    await startLease(leaseId, kind);
    await exec(leaseId, [
      "/bin/sh",
      "-c",
      `sleep 30 >/dev/null 2>&1 & echo $! > /workspace/${kind}-previous.pid; exit 0`,
    ]);
    const abort = new AbortController();
    const abortedExec = exec(
      leaseId,
      [
        "/bin/sh",
        "-c",
        `sleep 30 >/dev/null 2>&1 & echo $! > /workspace/${kind}-current.pid; wait`,
      ],
      abort.signal,
    );
    setTimeout((): void => {
      abort.abort();
    }, 500);
    await abortedExec;
    expect(
      (await exec(leaseId, ["/bin/sh", "-c", `kill -0 $(cat /workspace/${kind}-previous.pid)`]))
        .code,
    ).toBe(0);
    expect(
      (await exec(leaseId, ["/bin/sh", "-c", `kill -0 $(cat /workspace/${kind}-current.pid)`]))
        .code,
    ).not.toBe(0);
  }
}, 60_000);

// Kills: stopping one invocation stops the unit's other concurrent invocation or the unit itself.
test("stopping one invocation leaves a concurrent invocation and the unit running", async () => {
  await startLease("concurrent", "terminal");
  const workspace = join(workspaceRoot, "concurrent");
  const stopped = backend.execUnit({
    ...request("concurrent", "concurrent-stopped"),
    argv: ["/bin/sh", "-c", "printf ready > /workspace/stopped.ready; sleep 30"],
    limits: { ...limits, timeoutS: 10 },
  });
  const survivor = backend.execUnit({
    ...request("concurrent", "concurrent-survivor"),
    argv: ["/bin/sh", "-c", "printf ready > /workspace/survivor.ready; sleep 3"],
    limits: { ...limits, timeoutS: 10 },
  });
  const deadline = Date.now() + 5_000;
  while (
    !(await Bun.file(join(workspace, "stopped.ready")).exists()) ||
    !(await Bun.file(join(workspace, "survivor.ready")).exists())
  ) {
    if (Date.now() > deadline) throw new Error("concurrent invocations never started");
    await Bun.sleep(50);
  }
  expect(await backend.stopInvocation("concurrent", "concurrent-stopped")).toBe("proven");
  const survivorResult = await survivor;
  expect(survivorResult.code).toBe(0);
  expect(survivorResult.timedOut).toBe(false);
  expect((await stopped).timedOut).toBe(false);
  expect((await exec("concurrent", ["/bin/sh", "-c", "true"])).code).toBe(0);
}, 60_000);

// Kills: terminal abort leaves an invocation descendant alive after it escapes its parent's process group.
test("terminal abort removes a detached process tree", async () => {
  for (const kind of ["terminal", "scratch"] as const) {
    const leaseId = `abort-tree-${kind}`;
    await startLease(leaseId, kind);
    const abort = new AbortController();
    const abortedExec = exec(
      leaseId,
      [
        "/bin/sh",
        "-c",
        "setsid /bin/sh -c 'sleep 30 & echo $! > /workspace/detached.pid; wait' & echo $! > /workspace/detached-shell.pid; wait",
      ],
      abort.signal,
    );
    setTimeout((): void => {
      abort.abort();
    }, 500);
    await abortedExec;
    expect(
      (await exec(leaseId, ["/bin/sh", "-c", "kill -0 $(cat /workspace/detached.pid)"])).code,
    ).not.toBe(0);
  }
}, 60_000);

// Kills: the Linux backend does not cap combined command output at the requested limit.
test("rootless Podman caps command output", async () => {
  await startLease("output", "check");
  const overflow = await exec("output", ["/bin/sh", "-c", "head -c 4096 /dev/zero"]);
  expect(overflow.stdout.byteLength).toBe(128);
  expect(overflow.outputLimitReached).toBe(true);
}, 60_000);

// Kills: the Linux backend returns after timeout without reporting and reaping the command.
test("rootless Podman reports command timeout", async () => {
  await startLease("timeout", "check");
  expect((await exec("timeout", ["sleep", "30"])).timedOut).toBe(true);
}, 60_000);

// Kills: a check timeout returns while a background process survives because timeout cleanup skips reaping.
test("check timeout kills its background process", async () => {
  await startLease("timeout-background", "check");
  const timed = await exec("timeout-background", [
    "/bin/sh",
    "-c",
    "sleep 30 >/dev/null 2>&1 & echo $! > /workspace/timeout-background.pid; wait",
  ]);
  expect(timed.timedOut).toBe(true);
  expect(
    (
      await exec("timeout-background", [
        "/bin/sh",
        "-c",
        "kill -0 $(cat /workspace/timeout-background.pid)",
      ])
    ).code,
  ).not.toBe(0);
}, 60_000);

// Kills: an escaped holder can keep terminal output streams open after the primary command exits.
test("bounds terminal draining when an escaped holder keeps stdout open", async () => {
  await startLease("escaped-holder", "terminal");
  const startedAt = Date.now();
  const result = await exec("escaped-holder", [
    "/bin/sh",
    "-c",
    // The primary exits at once; the escaped holder keeps the inherited stdout open.
    "env -i setsid sh -c 'sleep 5' & exit 7",
  ]);
  expect(Date.now() - startedAt).toBeLessThan((limits.timeoutS + 2) * 1000);
  expect(result.code).toBe(7);
  expect(result.timedOut).toBe(false);
  expect(result.streamsClosedByBound).toBe(true);
  await backend.releaseUnit("escaped-holder");
}, 60_000);

// Kills: Podman mounts an image-declared volume over the scratch filesystem.
test("rootless Podman ignores image-declared volumes", async () => {
  await startLease("volumes", "check");
  const volumes = JSON.parse(
    await podman(["volume", "ls", "--format", "json"]),
  ) as readonly unknown[];
  expect(volumes).toHaveLength(0);
}, 60_000);

// Kills: the Linux backend cannot write or remove a workspace with subordinate-UID-owned files.
test("rootless Podman writes and removes its workspace tree", async () => {
  await startLease("workspace", "terminal");
  expect(
    (
      await exec("workspace", [
        "/bin/sh",
        "-c",
        "printf data > /workspace/result; cat /workspace/result",
      ])
    ).stdout,
  ).toEqual(new TextEncoder().encode("data"));
  await backend.releaseUnit("workspace");
  const workspace = join(workspaceRoot, "workspace");
  await backend.removeWorkspaceTree("workspace");
  expect(await Bun.file(workspace).exists()).toBe(false);
}, 60_000);
