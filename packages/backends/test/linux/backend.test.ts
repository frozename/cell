import {
  type CommandRequest,
  type CommandResult,
  LinuxContainerBackend,
  type ProcessHandle,
  type ProcessLaunchRequest,
} from "@cell/backends";
import { expect, test } from "bun:test";

const digestImage = `cell-check@sha256:${"a".repeat(64)}`;
const limits = { memGiB: 4, cpuPct: 200, pids: 64, timeoutS: 60, outputMaxBytes: 16 };
const encoder = new TextEncoder();

function result(code = 0, stdout = "", stderr = ""): CommandResult {
  return {
    code,
    stdout: encoder.encode(stdout),
    stderr: encoder.encode(stderr),
    timedOut: false,
    outputLimitReached: false,
  };
}

function options(
  run?: (request: CommandRequest) => Promise<CommandResult>,
  extra: Partial<ConstructorParameters<typeof LinuxContainerBackend>[0]> = {},
): ConstructorParameters<typeof LinuxContainerBackend>[0] {
  return {
    root: "/cell-state",
    workspaceRoot: "/workspace-root",
    dependencyRoot: "/dependency-root",
    imageAllowlist: [digestImage],
    podmanPath: "/usr/bin/podman",
    home: "/cell-state/podman/home",
    configHome: "/cell-state/podman/config",
    containersConfig: "/cell-state/podman/containers.conf",
    serviceUid: 2000,
    envAllowlist: ["CI", "TOKEN_VALUE"],
    assertWorkspacePathNoFollow: (_path: string, _root: string): void => undefined,
    ...extra,
    ...(run === undefined ? {} : { run }),
  };
}

async function rejectionReason(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => "resolved",
    (error: unknown) => String(error),
  );
}

function harness(results: readonly CommandResult[] = []): {
  backend: LinuxContainerBackend;
  calls: CommandRequest[];
} {
  const calls: CommandRequest[] = [];
  let index = 0;
  const backend = new LinuxContainerBackend(
    options((request) => {
      calls.push(request);
      const response = results[index] ?? result();
      index += 1;
      return Promise.resolve(response);
    }),
  );
  return { backend, calls };
}

function stream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller): void {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function fakeProcess(
  output: readonly Uint8Array[],
  error: readonly Uint8Array[],
  writes: Uint8Array[],
  exit = 0,
): ProcessHandle {
  return {
    stdin: {
      write: (chunk: Uint8Array): Promise<number> => {
        writes.push(chunk);
        return Promise.resolve(chunk.byteLength);
      },
      end: (): Promise<void> => Promise.resolve(),
    },
    stdout: stream(output),
    stderr: stream(error),
    exited: Promise.resolve(exit),
    kill: () => undefined,
  };
}

// Kills: a resource class loses an isolation flag, mount hardening option or option terminator before its image.
test("creates a confined digest-pinned unit without recursive host ownership changes", async () => {
  const { backend, calls } = harness();
  await backend.createUnit({
    leaseId: "lease-1",
    kind: "check",
    limits,
    image: digestImage,
    workspace: "/workspace-root/lease-1",
  });
  const argv = calls[0]?.argv ?? [];
  expect(argv).toContain("/workspace-root/lease-1:/workspace:rw,nosuid,nodev");
  expect(argv.at(-4)).toBe("--");
  expect(argv.at(-3)).toBe(digestImage);
  expect(argv.join(" ")).not.toContain(",U");
  expect(calls[0]?.env).toEqual({
    HOME: "/cell-state/podman/home",
    XDG_CONFIG_HOME: "/cell-state/podman/config",
    CONTAINERS_CONF: "/cell-state/podman/containers.conf",
  });
});

// Kills: lease cleanup becomes a no-op or treats an unproven rm failure as successful release.
test("release removes the whole unit and treats an already absent unit as success", async () => {
  const { backend, calls } = harness([result(0, "", "no such container")]);
  await backend.releaseUnit("lease-2");
  expect(calls[0]?.argv.slice(-3)).toEqual(["rm", "--force", "cell-lease-2"]);
  const { backend: failed } = harness([result(125, "", "permission denied")]);
  expect(await rejectionReason(failed.releaseUnit("lease-3"))).toContain("slot must be retired");
});

// Kills: failed startup leaves a created unit alive or reports a reusable slot after failed cleanup.
test("removes a partially started unit on startup failure", async () => {
  const calls: CommandRequest[] = [];
  const backend = new LinuxContainerBackend(
    options((request) => {
      calls.push(request);
      return Promise.resolve(request.argv.includes("start") ? result(1) : result());
    }),
  );
  expect(await rejectionReason(backend.startUnit("lease-4"))).toContain("could not start");
  expect(calls.at(-1)?.argv.slice(-3)).toEqual(["rm", "--force", "cell-lease-4"]);
});

// Kills: a check or build result is returned before all lease processes are reaped.
test("kills a check container before returning a nonzero execution result", async () => {
  const calls: CommandRequest[] = [];
  const backend = new LinuxContainerBackend(
    options((request) => {
      calls.push(request);
      return Promise.resolve(request.argv.includes("exec") ? result(2, "failed") : result());
    }),
  );
  await backend.createUnit({
    leaseId: "lease-check",
    kind: "check",
    limits,
    image: digestImage,
    workspace: "/workspace-root/lease-check",
  });
  const response = await backend.spawnIn({
    leaseId: "lease-check",
    argv: ["check"],
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal: new AbortController().signal,
  });
  expect(response.code).toBe(2);
  expect(calls.at(-1)?.argv.slice(-3)).toEqual(["rm", "--force", "cell-lease-check"]);
});

// Kills: check completion waits for descendants to close inherited output pipes before cleanup.
test("reaps a check unit when descendants keep its output streams open", async () => {
  const calls: string[][] = [];
  const backend = new LinuxContainerBackend(
    options(undefined, {
      spawn: (request): ProcessHandle => {
        calls.push([...request.argv]);
        const open = request.argv.includes("exec");
        return {
          stdout: open ? new ReadableStream<Uint8Array>() : stream([]),
          stderr: open ? new ReadableStream<Uint8Array>() : stream([]),
          exited: Promise.resolve(0),
          kill: (): void => {
            calls.push(["kill"]);
          },
        };
      },
    }),
  );
  await backend.createUnit({
    leaseId: "lease-open-pipes",
    kind: "check",
    limits,
    image: digestImage,
    workspace: "/workspace-root/lease-open-pipes",
  });
  await backend.spawnIn({
    leaseId: "lease-open-pipes",
    argv: ["check"],
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal: new AbortController().signal,
  });
  expect(calls.at(-1)?.slice(-3)).toEqual(["rm", "--force", "cell-lease-open-pipes"]);
});

// Kills: image input can become a Podman option or bypass the node-owned digest allowlist.
test("rejects flag-shaped, empty and unapproved images before Podman starts", async () => {
  const { backend, calls } = harness();
  for (const image of ["--privileged", "--network=host", "--", ""]) {
    expect(
      await rejectionReason(
        backend.createUnit({
          leaseId: "lease-image",
          kind: "check",
          limits,
          image,
          workspace: "/workspace-root/lease-image",
        }),
      ),
    ).toContain("image is not allowlisted");
  }
  expect(calls).toEqual([]);
});

// Kills: workspace root, dot segments or a parent segment are accepted as host mounts.
test("requires mount paths strictly below their configured roots", async () => {
  const { backend, calls } = harness();
  for (const workspace of [
    "/",
    "/workspace-root",
    "/workspace-root/../outside",
    "/workspace-root/./lease",
    "/workspace-root//lease",
  ]) {
    expect(
      await rejectionReason(
        backend.createUnit({
          leaseId: "lease-path",
          kind: "check",
          limits,
          image: digestImage,
          workspace,
        }),
      ),
    ).toContain("invalid workspace path");
  }
  expect(calls).toEqual([]);
});

// Kills: cwd validation accepts .., dot or absolute paths and executes outside the workspace.
test("rejects cwd traversal while accepting a workspace-relative directory", async () => {
  const { backend, calls } = harness();
  for (const cwd of ["..", "a/../b", "a/./b", "/tmp"]) {
    const reason = await rejectionReason(
      backend.spawnIn({
        leaseId: "lease-cwd",
        argv: ["bun", "test"],
        cwd,
        env: {},
        stdin: null,
        limits,
        signal: new AbortController().signal,
      }),
    );
    expect(reason).toContain("invalid workspace cwd");
  }
  expect(calls).toEqual([]);
});

// Kills: disabling environment validation allows an unapproved key or leaks a value into argv.
test("uses only approved environment names and never places their values in argv", async () => {
  const { backend, calls } = harness();
  await backend.spawnIn({
    leaseId: "lease-env",
    argv: ["bun", "test"],
    cwd: ".",
    env: { CI: "approved-secret-value" },
    stdin: null,
    limits,
    signal: new AbortController().signal,
  });
  expect(calls[0]?.argv).toContain("CI");
  expect(calls[0]?.argv).not.toContain("approved-secret-value");
  expect(calls[0]?.env["CI"]).toBe("approved-secret-value");
  expect(
    await rejectionReason(
      backend.spawnIn({
        leaseId: "lease-env",
        argv: ["bun"],
        cwd: ".",
        env: { HOME: "bad" },
        stdin: null,
        limits,
        signal: new AbortController().signal,
      }),
    ),
  ).toContain("invalid command environment");
});

// Kills: exec ignores timeoutS, buffers output beyond the combined cap or corrupts non-UTF8 bytes.
test("bounds combined binary output and distinguishes an enforced timeout", async () => {
  const writes: Uint8Array[] = [];
  let requestSeen: ProcessLaunchRequest | undefined;
  const backend = new LinuxContainerBackend(
    options(undefined, {
      spawn: (request): ProcessHandle => {
        requestSeen = request;
        const child: ProcessHandle = fakeProcess(
          [new Uint8Array([0, 255, 1, 2, 3, 4, 5, 6, 7, 8])],
          [new Uint8Array([9, 10, 11, 12, 13, 14, 15, 16, 17])],
          writes,
        );
        return child;
      },
    }),
  );
  const response = await backend.spawnIn({
    leaseId: "lease-bytes",
    argv: ["bin"],
    cwd: ".",
    env: {},
    stdin: new Uint8Array([0, 255, 1]),
    limits,
    signal: new AbortController().signal,
  });
  expect(response.stdout).toEqual(new Uint8Array([0, 255, 1, 2, 3, 4, 5, 6, 7, 8]));
  expect(response.stderr).toEqual(new Uint8Array([9, 10, 11, 12, 13, 14]));
  expect(response.outputLimitReached).toBe(true);
  expect(requestSeen?.stdinMode).toBe("pipe");
  expect(requestSeen?.argv).toContain("--interactive");
  expect(writes.flatMap((part) => [...part])).toEqual([0, 255, 1]);
});

// Kills: timeout is reported as an ordinary child exit instead of a distinct enforced outcome.
test("marks a process killed by timeout with the distinct timeout result", async () => {
  const { backend, calls } = harness([result(), { ...result(124), timedOut: true }]);
  await backend.createUnit({
    leaseId: "lease-timeout",
    kind: "check",
    limits,
    image: digestImage,
    workspace: "/workspace-root/lease-timeout",
  });
  const response = await backend.spawnIn({
    leaseId: "lease-timeout",
    argv: ["tool"],
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal: new AbortController().signal,
  });
  expect(calls[1]?.timeoutMs).toBe(60_000);
  expect(response.timedOut).toBe(true);
  expect(response.code).toBe(124);
  expect(calls.at(-1)?.argv.slice(-3)).toEqual(["rm", "--force", "cell-lease-timeout"]);
});

// Kills: the production runner invokes a shell or interpolates argv instead of spawning the configured binary directly.
test("production process runner passes a literal argv vector and minimal environment", async () => {
  let captured: ProcessLaunchRequest | undefined;
  const backend = new LinuxContainerBackend(
    options(undefined, {
      spawn: (request): ProcessHandle => {
        captured = request;
        const child: ProcessHandle = fakeProcess([], [], []);
        return child;
      },
    }),
  );
  await backend.spawnIn({
    leaseId: "lease-spawn",
    argv: ["tool", "$(touch marker)", ";"],
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal: new AbortController().signal,
  });
  expect(captured?.argv.slice(-4)).toEqual(["cell-lease-spawn", "tool", "$(touch marker)", ";"]);
  expect(captured?.argv[0]).toBe("/usr/bin/podman");
  expect(captured?.env).toEqual({
    HOME: "/cell-state/podman/home",
    XDG_CONFIG_HOME: "/cell-state/podman/config",
    CONTAINERS_CONF: "/cell-state/podman/containers.conf",
  });
});

// Kills: a one-entry UID map or missing GID coverage is accepted as subordinate identity isolation.
test("rejects incomplete subordinate UID and GID maps", async () => {
  const { backend, calls } = harness([
    result(
      0,
      JSON.stringify({
        host: {
          security: { rootless: true },
          cgroupVersion: "v2",
          idMappings: {
            uidmap: [{ container_id: 0, host_id: 100000, size: 1 }],
            gidmap: [{ container_id: 0, host_id: 100000, size: 1 }],
          },
        },
        store: { graphRoot: "/cell-state/podman/root", runRoot: "/cell-state/podman/runroot" },
      }),
    ),
  ]);
  expect(await backend.probe()).toEqual({
    available: false,
    detail: "Podman must be rootless with cgroup v2 and the configured storage root",
  });
  expect(calls).toHaveLength(1);
});

// Kills: creating and inspecting a unit is omitted before the backend reports an available flavour.
test("probe requires a safe inspected unit before offering the flavour", async () => {
  const info = result(
    0,
    JSON.stringify({
      host: {
        security: { rootless: true },
        cgroupVersion: "v2",
        idMappings: {
          uidmap: [{ container_id: 1, host_id: 100000, size: 10000 }],
          gidmap: [{ container_id: 1, host_id: 200000, size: 10000 }],
        },
      },
      store: { graphRoot: "/cell-state/podman/root", runRoot: "/cell-state/podman/runroot" },
    }),
  );
  const { backend } = harness([
    info,
    result(),
    result(
      0,
      JSON.stringify([
        {
          HostConfig: {
            Binds: [],
            CapDrop: ["ALL"],
            NetworkMode: "none",
            UsernsMode: "auto",
            Privileged: false,
            SecurityOpt: ["no-new-privileges"],
            User: "1000:1000",
            ReadonlyRootfs: true,
          },
          Mounts: [],
        },
      ]),
    ),
    result(),
  ]);
  expect(await backend.probe()).toEqual({
    available: true,
    detail: "rootless Podman with cgroup v2",
  });
});

// Kills: a constructor resolves a relative explicit root against the process working directory.
test("rejects an explicit relative state root", () => {
  expect(
    () => new LinuxContainerBackend(options(() => Promise.resolve(result()), { root: "relative" })),
  ).toThrow("state root must be absolute");
});
