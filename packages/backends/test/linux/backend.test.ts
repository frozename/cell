import { type CommandRequest, type CommandResult, LinuxContainerBackend } from "@cell/backends";
import { expect, test } from "bun:test";

function harness(results: readonly CommandResult[] = []): {
  readonly backend: LinuxContainerBackend;
  readonly calls: CommandRequest[];
} {
  const calls: CommandRequest[] = [];
  let index = 0;
  const backend = new LinuxContainerBackend({
    root: "/cell-state",
    run: (request): Promise<CommandResult> => {
      calls.push(request);
      const result = results[index] ?? { code: 0, stdout: "", stderr: "" };
      index += 1;
      return Promise.resolve(result);
    },
  });
  return { backend, calls };
}

const limits = { memGiB: 4, cpuPct: 200, pids: 64, timeoutS: 60, outputMaxBytes: 1024 };

// Kills: a resource class loses its exact Podman limit mapping or starts with different argv.
test("creates a check unit with its exact argv and hardening", async () => {
  const { backend, calls } = harness();
  await backend.createUnit({
    leaseId: "lease-1",
    kind: "check",
    limits,
    image: "cell-check:latest",
    workspace: "/work/lease-1",
  });
  expect(calls.map((call) => call.argv)).toEqual([
    [
      "podman",
      "--root",
      "/cell-state/podman/root",
      "--runroot",
      "/cell-state/podman/runroot",
      "create",
      "--name",
      "cell-lease-1",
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
      "64",
      "--memory",
      "4g",
      "--cpus",
      "2",
      "--userns=auto",
      "--user=1000:1000",
      "--volume",
      "/work/lease-1:/workspace:rw,U",
      "--workdir",
      "/workspace",
      "cell-check:latest",
      "sleep",
      "infinity",
    ],
    [
      "podman",
      "--root",
      "/cell-state/podman/root",
      "--runroot",
      "/cell-state/podman/runroot",
      "start",
      "cell-lease-1",
    ],
  ]);
});

// Kills: a command runs outside its container or an abort leaves the entire lease container alive.
test("spawns argv in the lease and removes the container on cancel", async () => {
  const calls: CommandRequest[] = [];
  let finishExec: ((result: CommandResult) => void) | undefined;
  const backend = new LinuxContainerBackend({
    root: "/cell-state",
    run: (request): Promise<CommandResult> => {
      calls.push(request);
      if (request.argv.includes("exec")) {
        return new Promise((resolve) => {
          finishExec = resolve;
        });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });
  const controller = new AbortController();
  const execution = backend.spawnIn({
    leaseId: "lease-2",
    argv: ["bun", "test"],
    cwd: ".",
    env: { CI: "1" },
    stdin: "input",
    limits,
    signal: controller.signal,
  });
  controller.abort();
  if (finishExec !== undefined) {
    finishExec({ code: 137, stdout: "", stderr: "" });
  }
  await execution;
  expect(calls.map((call) => call.argv)).toEqual([
    [
      "podman",
      "--root",
      "/cell-state/podman/root",
      "--runroot",
      "/cell-state/podman/runroot",
      "exec",
      "--user=1000:1000",
      "--workdir",
      "/workspace",
      "--env",
      "CI=1",
      "cell-lease-2",
      "bun",
      "test",
    ],
    [
      "podman",
      "--root",
      "/cell-state/podman/root",
      "--runroot",
      "/cell-state/podman/runroot",
      "rm",
      "--force",
      "cell-lease-2",
    ],
  ]);
});

// Kills: build, terminal or scratch receives different resource or isolation flags from check.
test("uses the class limits and isolation flags for every offered kind", async () => {
  for (const kind of ["check", "build", "terminal", "scratch"] as const) {
    const { backend, calls } = harness();
    await backend.createUnit({
      leaseId: `lease-${kind}`,
      kind,
      limits,
      image: `cell-${kind}:latest`,
      workspace: `/work/lease-${kind}`,
    });
    expect(calls.map((call) => call.argv)).toEqual([
      [
        "podman",
        "--root",
        "/cell-state/podman/root",
        "--runroot",
        "/cell-state/podman/runroot",
        "create",
        "--name",
        `cell-lease-${kind}`,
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
        "64",
        "--memory",
        "4g",
        "--cpus",
        "2",
        "--userns=auto",
        "--user=1000:1000",
        "--volume",
        `/work/lease-${kind}:/workspace:rw,U`,
        "--workdir",
        "/workspace",
        `cell-${kind}:latest`,
        "sleep",
        "infinity",
      ],
      [
        "podman",
        "--root",
        "/cell-state/podman/root",
        "--runroot",
        "/cell-state/podman/runroot",
        "start",
        `cell-lease-${kind}`,
      ],
    ]);
  }
});

// Kills: a dependency mount becomes writable or any host path beyond the workspace and dependencies is mounted.
test("mounts only the workspace and read-only dependency tree", async () => {
  const { backend, calls } = harness();
  await backend.createUnit({
    leaseId: "lease-deps",
    kind: "build",
    limits,
    image: "cell-build:latest",
    workspace: "/work/lease-deps",
    dependencies: "/cache/dependencies",
  });
  expect(calls[0]?.argv.filter((value) => value === "--volume")).toHaveLength(2);
  expect(calls[0]?.argv).toContain("/cache/dependencies:/workspace/node_modules:ro");
});

// Kills: any non-none runtime policy is silently substituted with a network-isolated unit.
test("refuses unsupported kinds and runtime network policies", async () => {
  const { backend, calls } = harness();
  const result = await backend
    .createUnit({
      leaseId: "lease-3",
      kind: "agent",
      limits,
      image: "cell-agent:latest",
      workspace: "/work/lease-3",
      runtimeNetwork: "brokered",
    })
    .then(
      () => "resolved",
      (error: unknown) => String(error),
    );
  expect(result).toContain("unsupported sandbox policy");
  expect(calls).toEqual([]);
});

// Kills: Podman is offered despite missing rootless, cgroup-v2 or storage-root guarantees.
test("probe reports unavailable when rootless cgroup v2 or storage root is missing", async () => {
  const { backend } = harness([
    {
      code: 0,
      stdout: JSON.stringify({
        host: { security: { rootless: false }, cgroupVersion: "v1" },
        store: { graphRoot: "/other", runRoot: "/other/run" },
      }),
      stderr: "",
    },
  ]);
  expect(await backend.probe()).toEqual({
    available: false,
    detail: "Podman must be rootless with cgroup v2 and the configured storage root",
  });
});

// Kills: a healthy configured rootless Podman installation is incorrectly reported unavailable.
test("probe accepts rootless Podman with cgroup v2, configured roots and subordinate UIDs", async () => {
  const { backend } = harness([
    {
      code: 0,
      stdout: JSON.stringify({
        host: {
          security: { rootless: true },
          cgroupVersion: "v2",
          idMappings: { uidmap: [{ host_id: 100_000 }] },
        },
        store: { graphRoot: "/cell-state/podman/root", runRoot: "/cell-state/podman/runroot" },
      }),
      stderr: "",
    },
  ]);
  expect(await backend.probe()).toEqual({
    available: true,
    detail: "rootless Podman with cgroup v2",
  });
});
