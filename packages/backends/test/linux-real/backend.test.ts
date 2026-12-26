import type { CommandResult, SpawnInArgs } from "@cell/backends";

import { afterAll, beforeAll, expect } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { scratchCheckArgv, scratchCheckReason } from "#linux-backend";

import { createBackendFixture, image, limits, podman, workspaceRoot } from "./backend-fixture.js";

const { backend, cleanup, setup, startLease, test } = await createBackendFixture();

beforeAll(setup, 60_000);
afterAll(cleanup, 120_000);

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

/**
 * Polls for up to ten seconds until the workload has written `name` at `path`, returning early once
 * `cancel` aborts, so a caller that no longer needs the answer leaves no poll running.
 */
async function workloadWrote(path: string, name: string, cancel: AbortSignal): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cancel.aborted) {
    if (((await stat(path).catch(() => undefined))?.size ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error(`the workload never wrote ${name}`);
    await Bun.sleep(20);
  }
}

/**
 * Starts an exec that only its abort can end, and aborts it once the workload has written `name`
 * to its workspace. A fixed timer could fire while the exec is still being placed, before any of
 * the processes the abort must remove exist. The poll races the exec, so an exec that settles
 * first fails at once with its own error. The exec is aborted and settled whatever happens. A
 * later exec must then still succeed: a lease that could no longer run one would fail each later
 * check with rc 125, which a check that a process died would read as success.
 */
async function abortOnceWritten(
  leaseId: string,
  argv: [string, ...string[]],
  name: string,
): Promise<CommandResult> {
  const abort = new AbortController();
  invocationCount += 1;
  const execution = backend.execUnit({
    ...request(leaseId, `inv-${String(invocationCount)}`, abort.signal),
    argv,
    limits: { ...limits, timeoutS: 20 },
  });
  const settled = execution.then(
    (): "settled" => "settled",
    (): "settled" => "settled",
  );
  const stopPolling = new AbortController();
  const written = workloadWrote(join(workspaceRoot, leaseId, name), name, stopPolling.signal).then(
    (): "written" => "written",
  );
  try {
    if ((await Promise.race([written, settled])) === "settled") {
      const early = await execution;
      throw new Error(
        `the exec returned rc ${String(early.code)} before the workload wrote ${name}`,
      );
    }
  } catch (error) {
    abort.abort();
    await settled;
    throw error;
  } finally {
    stopPolling.abort();
    await written.catch(() => undefined);
  }
  abort.abort();
  const result = await execution;
  expect((await exec(leaseId, ["/bin/sh", "-c", `test -s /workspace/${name}`])).code).toBe(0);
  return result;
}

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

// Kills: an exec whose stderr is not read again after a line too short to deliver at once, so the
// command blocks on a full pipe until its deadline.
test("rootless Podman delivers short lines and then 1 MiB of stderr", async () => {
  const large = 1_048_576;
  const leaseId = "stderr-progress";
  await startLease(leaseId, "terminal");
  const command = (execId: string, short: string): SpawnInArgs => ({
    ...request(leaseId, execId),
    argv: ["/bin/sh", "-c", `(${short} head -c ${String(large)} /dev/zero | tr '\\000' e) >&2`],
    limits: { ...limits, timeoutS: 10, outputMaxBytes: 2 * large },
  });
  const filler = "e".repeat(large);
  const {
    code,
    timedOut,
    stderr: collected,
  } = await backend.execUnit(command("stderr-progress-collected", "echo note; sleep 0.5;"));
  expect({ code, timedOut }).toEqual({ code: 0, timedOut: false });
  expect(collected.byteLength).toBe(5 + large);
  expect(new TextDecoder().decode(collected) === `note\n${filler}`).toBe(true);
  // A consumer that asks for bytes while the first line is being read earns the stream one further
  // read by itself, so the streamed command writes two.
  const stream = await backend.spawnInStream(
    command("stderr-progress-streamed", "echo note; sleep 0.5; echo more; sleep 0.5;"),
  );
  const [stdout, stderr, result] = await Promise.all([
    new Response(stream.stdout).text(),
    new Response(stream.stderr).text(),
    stream.exited,
  ]);
  expect(result).toMatchObject({ rc: 0, timedOut: false, outputLimitReached: false });
  expect(stdout).toBe("");
  expect(stderr.length).toBe(10 + large);
  expect(stderr === `note\nmore\n${filler}`).toBe(true);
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
    const aborted = await abortOnceWritten(
      leaseId,
      [
        "/bin/sh",
        "-c",
        `sleep 30 >/dev/null 2>&1 & echo $! > /workspace/${kind}-current.pid; wait`,
      ],
      `${kind}-current.pid`,
    );
    expect(aborted.timedOut).toBe(false);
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
    const aborted = await abortOnceWritten(
      leaseId,
      [
        "/bin/sh",
        "-c",
        "setsid /bin/sh -c 'sleep 30 & echo $! > /workspace/detached.pid; wait' & echo $! > /workspace/detached-shell.pid; wait",
      ],
      "detached.pid",
    );
    expect(aborted.timedOut).toBe(false);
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
      "/home/sandbox:rw,noexec,nosuid,nodev",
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
