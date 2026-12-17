import type { CommandResult, SpawnInArgs } from "@cell/backends";
import type { ExecOptions, ExecResult, IsolationUnit } from "@cell/executor";

import { backendsForPlatform } from "@cell/backends";
import { runExec, selectBackend } from "@cell/executor";
import { afterAll, beforeAll, expect } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend, scratchCheckArgv, scratchCheckReason } from "#linux-backend";

import { verifyLeaseRuntime } from "./lease-runtime-case.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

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
  if (!ready) return;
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
  if (!ready) return;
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
}, 120_000);

// Kills: the Linux backend reports a false Podman probe as a generic failure without its reason.
test("rootless Podman probe reports availability and its failure reason", async () => {
  await podman(["version"]);
  const probe = await backend.probe();
  expect(probe.available, probe.detail).toBe(true);
  expect(probe.detail).toBe("rootless Podman with cgroup v2");
  expect(probe.storageLimit).toBeOneOf(["enforced", "separated", "unenforced"]);
}, 60_000);

// Kills: the Linux backend fails to create, start, or execute in a fresh rootless unit.
test("rootless Podman creates, starts, and executes a unit", async () => {
  await startLease("exec", "check");
  expect((await exec("exec", ["/bin/printf", "ready"])).stdout).toEqual(
    new TextEncoder().encode("ready"),
  );
}, 60_000);

// Kills: allowlisted client environment reaches the container only through Podman's environment.
test("rootless Podman delivers allowlisted environment to the exec", async () => {
  await startLease("env", "check");
  const result = await backend.execUnit({
    ...request("env", "env-inv"),
    argv: ["/usr/bin/printenv", "CI"],
    env: { CI: "env-file-value" },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toEqual(new TextEncoder().encode("env-file-value\n"));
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

// Kills: Podman mounts an image-declared volume over the scratch filesystem, or a unit's tmpfs
// volumes outlive the unit.
test("rootless Podman ignores image-declared volumes", async () => {
  await startLease("volumes", "check");
  const [unit] = JSON.parse(await podman(["inspect", "cell-volumes"])) as readonly {
    readonly Mounts: readonly {
      readonly Type: string;
      readonly Name?: string;
      readonly Destination: string;
    }[];
  }[];
  const volumes = (unit?.Mounts ?? []).filter((mount) => mount.Type === "volume");
  // The only volumes are the sandbox's two named tmpfs volumes, never the image's /data.
  expect(volumes.map((volume) => volume.Destination).sort()).toEqual(["/home/sandbox", "/tmp"]);
  expect(volumes.map((volume) => volume.Name).sort()).toEqual([
    "cell-volumes-home",
    "cell-volumes-tmp",
  ]);
  await backend.releaseUnit("volumes");
  const remaining = (await podman(["volume", "ls", "--format", "{{.Name}}"])).split("\n");
  for (const volume of volumes) {
    expect(volume.Name).toBeDefined();
    expect(remaining).not.toContain(volume.Name);
  }
}, 60_000);

// Kills: a scratch check that passes a unit whose /tmp volume Podman bound as its host directory,
// the shape a tmpfs volume takes when Podman skips mounting it, or one that fails a started lease.
test("the scratch check refuses a volume bound as its host directory", async () => {
  await startLease("scratch-pass", "check");
  const [, , ...script] = scratchCheckArgv("cell-scratch-pass");
  expect(
    scratchCheckReason(await podman(["exec", "cell-scratch-pass", ...script]), limits),
  ).toBeUndefined();
  await backend.releaseUnit("scratch-pass");
  await podman(["volume", "create", "scratch-check-plain"]);
  try {
    const [shell = "/bin/sh", ...rest] = script;
    const observed = await podman([
      "run",
      "--rm",
      "--network=none",
      "--user=1000:1000",
      "--mount",
      "type=volume,source=scratch-check-plain,destination=/tmp,rw,noexec,nosuid,nodev,U=true",
      "--tmpfs",
      "/home/sandbox:rw,noexec,nosuid,nodev,mode=0700,uid=1000,gid=1000",
      "--entrypoint",
      shell,
      image,
      ...rest,
    ]);
    expect(scratchCheckReason(observed, limits)).toContain("probe tmpfs mount for /tmp");
  } finally {
    await podman(["volume", "rm", "--force", "scratch-check-plain"]);
  }
}, 60_000);

// Kills: a probe that leaves sandbox volumes no container uses, or sweeps volumes it does not own.
test("the probe sweeps orphan sandbox tmpfs volumes and nothing else", async () => {
  await podman(["volume", "create", "cell-orphan-sweep-tmp"]);
  await podman(["volume", "create", "orphan-sweep-keep"]);
  try {
    expect((await backend.probe()).available).toBe(true);
    const remaining = (await podman(["volume", "ls", "--format", "{{.Name}}"])).split("\n");
    expect(remaining).not.toContain("cell-orphan-sweep-tmp");
    expect(remaining).toContain("orphan-sweep-keep");
  } finally {
    await podman(["volume", "rm", "--force", "orphan-sweep-keep"]);
  }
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

const executorLimits = { ...limits, timeoutS: 300 };
type LeaseKind = "check" | "terminal";

async function executorLease(
  leaseId: string,
  kind: LeaseKind,
  podmanPath?: string,
): Promise<IsolationUnit> {
  const candidates = backendsForPlatform("linux", {
    root,
    imageAllowlist: [image],
    envAllowlist: [],
    ...(podmanPath === undefined ? {} : { podmanPath }),
  });
  const selected = await selectBackend(candidates, "linux-container");
  if (selected?.createLease === undefined) throw new Error("Linux executor backend unavailable");
  const workspace = join(workspaceRoot, leaseId);
  await mkdir(join(workspace, "node_modules"), { recursive: true });
  leases.add(leaseId);
  return await selected.createLease({
    leaseId,
    kind,
    workspaceRoot: workspace,
    limits: executorLimits,
  });
}

interface ExecutorRun {
  readonly execId: string;
  readonly argv: ExecOptions["args"]["argv"];
  readonly timeoutS?: number;
  readonly signal?: AbortSignal;
  readonly clock?: ExecOptions["clock"];
  readonly onStdout?: (stdout: string) => void;
  readonly onStderr?: (stderr: string) => void;
}

async function runInLease(
  unit: IsolationUnit,
  kind: LeaseKind,
  run: ExecutorRun,
): Promise<{
  readonly result: ExecResult;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}> {
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  const result = await runExec({
    unit,
    kind,
    limits: executorLimits,
    args: {
      execId: run.execId,
      argv: run.argv,
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: run.timeoutS ?? 10,
      outputMaxBytes: limits.outputMaxBytes,
    },
    allowedEnv: new Set(),
    isCredentialValue: () => false,
    signal: run.signal ?? new AbortController().signal,
    stdout: (bytes) => {
      stdout.push(bytes);
      run.onStdout?.(Buffer.concat(stdout).toString());
    },
    stderr: (bytes) => {
      stderr.push(bytes);
      run.onStderr?.(Buffer.concat(stderr).toString());
    },
    ...(run.clock === undefined ? {} : { clock: run.clock }),
  });
  return { result, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

// Kills: the selected check backend omits the executor quota/trailer or fails to reap after foreground exit.
test("selected rootless check lease caps output, emits the RC trailer and reaps the unit", async () => {
  const leaseId = "executor-check";
  const unit = await executorLease(leaseId, "check");
  const run = await runInLease(unit, "check", {
    execId: "quota",
    argv: ["/bin/sh", "-c", "touch /tmp/before-reap; head -c 4096 /dev/zero; exit 7"],
  });
  expect(run.result).toEqual({ sshExit: 7, retireSlot: false });
  expect(run.stdout).toEqual(Buffer.alloc(128));
  expect(run.stderr.toString()).toMatch(
    /^@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 7 [\d.]+ [\d.]+ \d+@@\n$/,
  );
  // Inspect the same running container before another check can reap it.
  expect(
    await podman(["exec", `cell-${leaseId}`, "/bin/sh", "-c", "test ! -e /tmp/before-reap"]),
  ).toBe("");
}, 60_000);

function fixtureClock(): {
  readonly clock: NonNullable<ExecOptions["clock"]>;
  readonly expire: () => void;
} {
  let now = 0;
  let expire = (): void => undefined;
  return {
    clock: {
      now: () => now,
      schedule(ms, callback) {
        if (ms === 300_000) {
          expire = callback;
          return (): void => {
            expire = (): void => undefined;
          };
        }
        const timer = setTimeout(callback, ms);
        return () => {
          clearTimeout(timer);
        };
      },
    },
    expire: (): void => {
      now = 300_000;
      expire();
    },
  };
}

// Kills: the backend owns rc 124 or runExec changes the frozen v1-timeout-test marker bytes.
test("selected rootless check lease emits the exit-table bytes on executor timeout", async () => {
  const leaseId = "executor-timeout";
  const unit = await executorLease(leaseId, "check");
  await podman([
    "exec",
    `cell-${leaseId}`,
    "/bin/sh",
    "-c",
    "printf '%s\\n' '#!/bin/sh' 'printf \"bun test v1.4.3\\n\" >&2' 'exec sleep 30' >/workspace/bun; chmod +x /workspace/bun",
  ]);
  const { clock, expire } = fixtureClock();
  const run = await runInLease(unit, "check", {
    execId: "timeout",
    argv: ["./bun", "test"],
    timeoutS: 300,
    clock,
    // Advance only after the real child produces the fixture's first line.
    onStderr: (stderr) => {
      if (stderr === "bun test v1.4.3\n") expire();
    },
  });
  const fixtureBytes = Buffer.from("bun test v1.4.3\nsandbox-exec: bun timed out after 300s\n");
  expect(run.result).toEqual({ sshExit: 124, retireSlot: false });
  expect(run.stderr.subarray(0, fixtureBytes.length)).toEqual(fixtureBytes);
  expect(run.stderr.subarray(fixtureBytes.length).toString()).toMatch(
    /^@@SANDBOX-RC 124 300 [\d.]+ \d+@@\n$/,
  );
}, 60_000);

function disconnectOnReady(unit: IsolationUnit): ReturnType<typeof runInLease> {
  const controller = new AbortController();
  return runInLease(unit, "terminal", {
    execId: "disconnect",
    argv: ["/bin/sh", "-c", "echo $$ >/workspace/current.pid; printf ready; exec sleep 30"],
    signal: controller.signal,
    onStdout: (stdout) => {
      if (stdout === "ready") controller.abort();
    },
  });
}

// Kills: terminal disconnect removes or restarts the entire unit instead of stopping the addressed exec.
test("selected rootless terminal lease stops one invocation and preserves other work", async () => {
  const unit = await executorLease("executor-terminal", "terminal");
  const prior = await runInLease(unit, "terminal", {
    execId: "prior",
    argv: ["/bin/sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $! >/workspace/prior.pid"],
  });
  expect(prior.result).toEqual({ sshExit: 0, retireSlot: false });
  expect((await disconnectOnReady(unit)).result).toEqual({ sshExit: 69, retireSlot: false });
  const proof = await runInLease(unit, "terminal", {
    execId: "proof",
    argv: [
      "/bin/sh",
      "-c",
      'kill -0 $(cat prior.pid) && cur=$(cat current.pid) && ! kill -0 "$cur" 2>/dev/null',
    ],
  });
  expect(proof.result).toEqual({ sshExit: 0, retireSlot: false });
}, 60_000);

// Kills: the lease adapter reports an injected stop failure as a reusable terminal slot.
test("selected rootless terminal lease retires on an unproven invocation stop", async () => {
  const podmanPath = join(root, "podman-failed-stop");
  await writeFile(
    podmanPath,
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = cell-reap ]; then exit 125; fi
done
exec /usr/bin/podman "$@"
`,
    { mode: 0o755 },
  );
  const unit = await executorLease("executor-stop-failure", "terminal", podmanPath);
  try {
    const run = await disconnectOnReady(unit);
    expect(run.stdout.toString()).toBe("ready");
    expect(run.result).toEqual({ sshExit: 69, retireSlot: true });
    expect(run.stderr.toString()).toBe("@@SANDBOX-ERR unavailable Execution unavailable@@\n");
  } finally {
    await unit.cleanup();
  }
}, 60_000);

// Kills: releasing a runtime without deleting its container or running without the synced tree.
test("rootless Podman supports a full executor LeaseRuntime lifecycle", async () => {
  const leaseId = "lease-runtime";
  const workspace = join(workspaceRoot, leaseId);
  await mkdir(join(workspace, "node_modules"), { recursive: true });
  leases.add(leaseId);
  await verifyLeaseRuntime(backend, leaseId, workspace, executorLimits);
  const names = await podman(["ps", "-a", "--format", "{{.Names}}"]);
  expect(names.split("\n")).not.toContain(`cell-${leaseId}`);
}, 120_000);
