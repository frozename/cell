import type { SandboxKind } from "@cell/contract";

import {
  type IsolationBackend,
  type IsolationLeaseOptions,
  type IsolationSpawnOptions,
  type IsolationUnit,
  runStructuredExec,
  type StructuredExecResult,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

const leaseId = "executor-lease";
const execId = "executor-invocation";
type State = Awaited<ReturnType<typeof harness>>;

async function createLease(
  state: State,
  kind: SandboxKind,
  options: Partial<Pick<IsolationLeaseOptions, "workspaceRoot" | "image">> = {},
): Promise<IsolationUnit> {
  const workspaceRoot = options.workspaceRoot ?? (await prepareWorkspace(state));
  const backend: IsolationBackend = state.backend;
  expect(typeof backend.createLease).toBe("function");
  if (backend.createLease === undefined) throw new Error("missing Linux createLease");
  return await backend.createLease({ leaseId, kind, limits, workspaceRoot, ...options });
}

async function prepareWorkspace(state: State, name = leaseId): Promise<string> {
  const workspace = join(state.root, "workspaces", name);
  await mkdir(workspace, { recursive: true });
  return workspace;
}

function spawnOptions(options: Partial<IsolationSpawnOptions> = {}): IsolationSpawnOptions {
  return {
    execId,
    argv: ["tool"],
    cwd: ".",
    env: {},
    stdin: new ReadableStream({
      start(controller): void {
        controller.close();
      },
    }),
    limits,
    signal: new AbortController().signal,
    ...options,
  };
}

async function podmanArgs(state: State): Promise<string> {
  return await readFile(state.argvLog, "utf8");
}

// Kills: a Linux lease is not created and started with the granted resources, or cleanup does not release it.
test("creates, starts and repeatedly releases the lease", async () => {
  const state = await harness({ missingOnRepeatRemoval: true });
  try {
    const unit = await createLease(state, "terminal");
    const created = await podmanArgs(state);
    expect(created).toMatch(/\ncreate\n--name\ncell-executor-lease\n/);
    expect(created).toContain(`\n${image}\n`);
    expect(created).toContain(
      `\n${await realpath(join(state.root, "workspaces", leaseId))}:/workspace:U,nosuid,nodev\n`,
    );
    expect(created).toContain("\n--pids-limit\n64\n--memory\n4g\n--cpus\n2\n");
    expect(created.indexOf("\nstart\ncell-executor-lease\n")).toBeGreaterThan(
      created.indexOf(image),
    );
    await unit.cleanup();
    await unit.cleanup();
    await state.backend.releaseUnit(leaseId); // Direct API also accepts an already removed unit.
    expect(
      (await podmanArgs(state)).match(
        /\nrm\n--force\n--volumes\n--time\n0\ncell-executor-lease\n/g,
      ) ?? [],
    ).toHaveLength(2);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a mismatched workspace root is silently ignored at admission.
test("refuses a root other than the lease workspace", async () => {
  const state = await harness();
  try {
    expect(
      await rejectionReason(createLease(state, "terminal", { workspaceRoot: state.root })),
    ).toContain("workspace root");
    expect(await Bun.file(state.argvLog).exists()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: failed start removes the container but does not release the lease's backend bookkeeping.
test("releases a check lease before rethrowing start failure", async () => {
  const state = await harness({ startFailure: true });
  try {
    expect(await rejectionReason(createLease(state, "check"))).toContain(
      "Podman start isolation unit",
    );
    expect(await podmanArgs(state)).toMatch(
      /\nstart\ncell-executor-lease\n[\s\S]*\nrm\n--force\n--volumes\n--time\n0\ncell-executor-lease\n/,
    );
    expect((await podmanArgs(state)).match(/\nrm\n/g)).toHaveLength(1);
    expect(await rejectionReason(state.backend.stopInvocation(leaseId, execId))).toContain(
      "unknown exec id",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: spawn buffers the command or its stdin, substitutes an exec ID, or omits the fixed watchdog grace.
test("streams an addressed invocation with time beyond the executor deadline", async () => {
  const state = await harness({ delaySeconds: 1.2 });
  try {
    const unit = await createLease(state, "terminal");
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const child = await unit.spawn(
      spawnOptions({ argv: ["sleep-long"], cwd: "sub", env: { CI: "1" }, stdin: input.readable }),
    );
    const output = child.stdout.getReader();
    const text = new TextDecoder();
    expect(text.decode((await output.read()).value)).toBe("ok");
    const writer = input.writable.getWriter();
    await writer.write(new Uint8Array([0, 1]));
    await writer.write(new Uint8Array([2, 255]));
    await writer.close();
    expect(await child.exited).toEqual({ rc: 0, cpuS: 0, peakRssKiB: 0 });
    expect(await Bun.file(state.stdinLog).bytes()).toEqual(Uint8Array.of(0, 1, 2, 255));
    const args = await podmanArgs(state);
    expect(args).toContain("\n--workdir\n/workspace/sub\n--env-file\n");
    expect(await readFile(state.envFileLog, "utf8")).toBe("CI=1\n");
    const marker = createHash("sha256").update(execId).digest("hex");
    expect(await Bun.file(state.envLog).text()).toContain(
      `SANDBOX_INVOCATION=cell-exec-${marker}\0`,
    );
    expect(await Bun.file(state.envLog).text()).not.toContain("CI=1");
    await unit.kill(execId);
    expect(await podmanArgs(state)).toContain("cgroup.kill");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: abort while spawn is pending still launches the Podman exec, for a gated or a whole-unit
// lease, or leaves the cancelled exec ID registered so it cannot be used again.
test.each(["terminal", "check"] as const)(
  "an aborted %s launch never reaches Podman",
  async (kind) => {
    const state = await harness();
    try {
      const unit = await createLease(state, kind);
      const abort = new AbortController();
      const child = unit.spawn(spawnOptions({ signal: abort.signal }));
      abort.abort();
      expect(await rejectionReason(child)).toContain("invocation cancelled before launch");
      expect(await podmanArgs(state)).not.toContain("\nexec\n");
      expect(await rejectionReason((await unit.spawn(spawnOptions())).exited)).toBe("resolved");
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: spawnLease's launch-failure path stops removing the client env file, so an aborted launch leaves it in the state root.
test("an aborted launch removes the client env file it wrote", async () => {
  const state = await harness();
  try {
    const unit = await createLease(state, "terminal");
    const abort = new AbortController();
    const child = unit.spawn(spawnOptions({ env: { CI: "1" }, signal: abort.signal }));
    abort.abort();
    expect(await rejectionReason(child)).toContain("invocation cancelled before launch");
    expect(await readdir(join(state.root, "exec-env"))).toEqual([]);
    expect(await podmanArgs(state)).not.toContain("\nexec\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: check/build per-exec or whole-unit kill uses invocation stop or removal instead of reaping.
test.each(["check", "build"] as const)(
  "%s stops at unit scope with and without an exec ID",
  async (kind) => {
    const state = await harness();
    try {
      const unit = await createLease(state, kind);
      await (
        await unit.spawn(spawnOptions())
      ).exited;
      expect(await rejectionReason(unit.kill(execId))).toBe("resolved");
      expect(await rejectionReason(unit.kill())).toBe("resolved");
      const log = await podmanArgs(state);
      expect(log.match(/\nstop\n--time\n0\ncell-executor-lease\n/g)).toHaveLength(2);
      expect(log).not.toContain("\nrm\n");
      expect(log).not.toContain("cgroup.kill");
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: an interactive lease's whole-unit kill reaps instead of removing the unit.
test.each(["terminal", "scratch"] as const)(
  "%s whole-unit kill removes the container",
  async (kind) => {
    const state = await harness();
    try {
      const unit = await createLease(state, kind);
      await unit.kill();
      const log = await podmanArgs(state);
      expect(log).toContain("\nrm\n--force\n--volumes\n--time\n0\ncell-executor-lease\n");
      expect(log).not.toContain("\nstop\n");
    } finally {
      await cleanup(state.root);
    }
  },
);

function run(
  unit: IsolationUnit,
  kind: SandboxKind,
  options: {
    signal?: AbortSignal;
    disconnect?: AbortSignal;
    onStdout?: () => void;
    onStderr?: (bytes: Uint8Array) => void;
    outputMaxBytes?: number;
  } = {},
): Promise<StructuredExecResult> {
  return runStructuredExec(
    {
      unit,
      kind,
      limits,
      args: {
        execId,
        argv: ["tool"],
        cwd: ".",
        env: {},
        stdin: null,
        timeoutS: 1,
        outputMaxBytes: options.outputMaxBytes ?? 16,
      },
      allowedEnv: new Set(),
      isCredentialValue: () => false,
      signal: options.signal ?? new AbortController().signal,
      stdout: () => {
        options.onStdout?.();
      },
      stderr: options.onStderr ?? ((): void => undefined),
    },
    options.disconnect,
  );
}

// Kills: clipping lease-path stderr inside the backend before the executor applies its shared cap.
test("lease spawn leaves stderr uncapped for the executor", async () => {
  const stderr = "@@SANDBOX-RC fake@@";
  const state = await harness({ output: "", stderr });
  try {
    const unit = await createLease(state, "terminal");
    const child = await unit.spawn(spawnOptions({ limits: { ...limits, outputMaxBytes: 4 } }));
    expect(await new Response(child.stderr).text()).toBe(stderr);
    expect((await child.exited).rc).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: losing the cap flag at the backend boundary or transforming the retained stderr bytes.
test("structured exec caps raw backend stderr without adding protocol lines", async () => {
  const state = await harness({ output: "", stderr: "@@SANDBOX-RC fake@@" });
  try {
    const unit = await createLease(state, "terminal");
    const decoder = new TextDecoder();
    const stderr: string[] = [];
    expect(
      await run(unit, "terminal", {
        outputMaxBytes: 4,
        onStderr: (bytes) => {
          stderr.push(decoder.decode(bytes));
        },
      }),
    ).toMatchObject({
      ok: true,
      result: { rc: 0, timedOut: false },
      outputLimited: true,
      retireSlot: false,
    });
    expect(stderr.join("")).toBe("@@SA");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: rejecting an existing lease-ID directory or deleting its retained contents during unit cleanup.
test("mounts a prepared retained workspace without creating or removing it", async () => {
  const state = await harness();
  try {
    const workspaceRoot = await prepareWorkspace(state);
    const file = join(workspaceRoot, "retained.txt");
    await writeFile(file, "retained");
    const unit = await createLease(state, "terminal", { workspaceRoot });
    await unit.cleanup();
    const log = await podmanArgs(state);
    expect(log).toContain(`\n${await realpath(workspaceRoot)}:/workspace:U,nosuid,nodev\n`);
    expect(log).not.toContain("\nunshare\n");
    expect(await readFile(file, "utf8")).toBe("retained");
    expect(await readdir(join(state.root, "workspaces"))).toEqual([leaseId]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: allowing createLease to mount a different lease's direct child.
test("rejects another lease's workspace before creating a container", async () => {
  const state = await harness();
  try {
    const workspaceRoot = await prepareWorkspace(state, "other-lease");
    const refusal = await createLease(state, "terminal", { workspaceRoot }).then(
      () => "accepted",
      (error: unknown) => (error instanceof Error ? error.message : "unknown error"),
    );
    expect(refusal).toContain("match the lease ID");
    expect(await Bun.file(state.argvLog).exists()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: workspace admission checks the lexical path only or accepts a nonexistent or non-directory path.
test("rejects a symlink escape, an absent workspace and a file before Podman", async () => {
  const state = await harness();
  try {
    const workspaceRoot = join(state.root, "workspaces", leaseId);
    expect(await rejectionReason(createLease(state, "terminal", { workspaceRoot }))).toContain(
      "workspace root",
    );
    await writeFile(workspaceRoot, "not a directory");
    expect(await rejectionReason(createLease(state, "terminal", { workspaceRoot }))).toContain(
      "workspace root",
    );
    const escaped = join(state.root, "workspaces", "escaped");
    await symlink(state.root, escaped);
    expect(
      await rejectionReason(createLease(state, "terminal", { workspaceRoot: escaped })),
    ).toContain("workspace root");
    expect(await Bun.file(state.argvLog).exists()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a released handle remains usable, a spawn on it is refused by the lease teardown rather
// than the handle's own closed check, or concurrent cleanup issues two removals.
test("closes the lease and shares concurrent release", async () => {
  const state = await harness();
  try {
    const unit = await createLease(state, "terminal");
    await Promise.all([unit.cleanup(), unit.cleanup()]);
    expect(await rejectionReason(unit.spawn(spawnOptions()))).toBe(
      "Error: isolation lease is closed",
    );
    expect(await rejectionReason(unit.kill(execId))).toContain("closed");
    const log = await podmanArgs(state);
    expect(log.match(/\nrm\n/g)).toHaveLength(1);
    expect(log).not.toContain("\nexec\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: createLease picks the first image from an ambiguous allowlist or ignores an explicit selection.
test("requires an explicit allowlisted image when there is no unique default", async () => {
  const other = `cell-other@sha256:${"b".repeat(64)}`;
  const state = await harness({ imageAllowlist: [image, other] });
  try {
    expect(await rejectionReason(createLease(state, "terminal"))).toContain("exactly one");
    expect(
      await rejectionReason(createLease(state, "terminal", { image: "not-allowed" })),
    ).toContain("not allowlisted");
    expect(await Bun.file(state.argvLog).exists()).toBe(false);
    const unit = await createLease(state, "terminal", { image: other });
    expect(await podmanArgs(state)).toContain(`\n${other}\n`);
    expect(await podmanArgs(state)).not.toContain(`\n${image}\n`);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: missing image selection with an empty allowlist does not report the default-selection rule.
test("refuses a default image when nothing is allowlisted", async () => {
  const state = await harness({ imageAllowlist: [] });
  try {
    expect(await rejectionReason(createLease(state, "terminal"))).toContain("exactly one");
    expect(await Bun.file(state.argvLog).exists()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a targeted stop for an unregistered exec scans, reaps, or retires the lease.
test.each(["terminal", "check"] as const)("unknown exec is a proven no-op for %s", async (kind) => {
  const state = await harness({ cleanupToolMissing: true, reapFailure: true });
  try {
    const unit = await createLease(state, kind);
    const before = await podmanArgs(state);
    expect(await rejectionReason(unit.kill(execId))).toBe("resolved");
    expect(await podmanArgs(state)).toBe(before);
    expect((await (await unit.spawn(spawnOptions())).exited).rc).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a whole-unit reap lets an already registered launch start after the reap begins.
test("reaping a check cancels a pending launch", async () => {
  const state = await harness();
  try {
    const unit = await createLease(state, "check");
    const spawn = rejectionReason(unit.spawn(spawnOptions()));
    await unit.kill(execId);
    expect(await spawn).toContain("invocation cancelled before launch");
    const log = await podmanArgs(state);
    expect(log).not.toContain("\nexec\n");
    expect(log.match(/\nstop\n/g)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: arguments containing a NUL in the child environment reach Podman.
test("refuses NUL environment names and values before spawn", async () => {
  const state = await harness();
  try {
    const unit = await createLease(state, "terminal");
    const envs: IsolationSpawnOptions["env"][] = [{ CI: "before\0after" }, { "CI\0": "value" }];
    for (const env of envs) {
      expect(await rejectionReason(unit.spawn(spawnOptions({ env })))).toContain(
        "invalid command environment",
      );
    }
    expect(await podmanArgs(state)).not.toContain("\nexec\n");
  } finally {
    await cleanup(state.root);
  }
});

async function waitForStopScan(state: State): Promise<void> {
  const deadline = performance.now() + 1000;
  while (!(await Bun.file(join(state.root, "stop-started")).exists())) {
    if (performance.now() >= deadline) throw new Error("Podman stop scan did not start");
    await Bun.sleep(5);
  }
}

// Kills: concurrent removals race an in-flight stop scan, or a losing scan retires a removed lease.
test("whole-unit removal supersedes a failing invocation stop without racing it", async () => {
  const state = await harness({ blockedStopFailure: true });
  try {
    const unit = await createLease(state, "terminal");
    await (
      await unit.spawn(spawnOptions())
    ).exited;
    const stop = rejectionReason(unit.kill(execId));
    await waitForStopScan(state);
    const remove = rejectionReason(unit.kill());
    const release = rejectionReason(unit.cleanup());
    await Bun.sleep(80);
    expect(await podmanArgs(state)).not.toContain("\nrm\n");
    await writeFile(join(state.root, "resume-stop"), "");
    expect(await Promise.all([stop, remove, release])).toEqual([
      "resolved",
      "resolved",
      "resolved",
    ]);
    expect((await podmanArgs(state)).match(/\nrm\n/g)).toHaveLength(1);
    const recreated = await createLease(state, "terminal");
    expect((await (await recreated.spawn(spawnOptions())).exited).rc).toBe(0);
  } finally {
    await writeFile(join(state.root, "resume-stop"), "");
    await cleanup(state.root);
  }
});

// Kills: a stop requested during removal races it, or rejects before the stronger stop settles.
test("a registered invocation stop joins removal already in progress", async () => {
  const state = await harness({ cleanupToolMissing: true });
  try {
    const unit = await createLease(state, "terminal");
    await (
      await unit.spawn(spawnOptions())
    ).exited;
    const release = rejectionReason(unit.cleanup());
    const stop = rejectionReason(unit.kill(execId));
    expect(await Promise.all([stop, release])).toEqual(["resolved", "resolved"]);
    const log = await podmanArgs(state);
    expect(log.match(/\nrm\n/g)).toHaveLength(1);
    expect(log).not.toContain("cgroup.kill");
    expect(await rejectionReason(unit.kill(execId))).toContain("closed");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a successful removal clears the sticky retirement from an already failed stop.
test.each(["killUnit", "releaseUnit"] as const)("retirement survives %s", async (remove) => {
  const state = await harness({ cleanupToolMissing: true, reapFailure: true });
  try {
    const unit = await createLease(state, "terminal");
    await (
      await unit.spawn(spawnOptions())
    ).exited;
    expect(await rejectionReason(unit.kill(execId))).toContain("slot must be retired");
    if (remove === "killUnit") {
      expect(await state.backend.killUnit(leaseId)).toBe(true);
    } else {
      await state.backend.releaseUnit(leaseId);
    }
    expect(
      await rejectionReason(
        state.backend.spawnInStream({ ...spawnOptions(), leaseId, execId: "next" }),
      ),
    ).toContain("slot must be retired");
    expect((await podmanArgs(state)).match(/\nrm\n/g)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: failed start retries removal or throws a stale error instead of preserving startup and removal failures.
test("failed start with unproven removal reports both errors from one transaction", async () => {
  const state = await harness({ startFailure: true, removeFailure: true });
  try {
    const error = await createLease(state, "terminal").catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw new Error("missing aggregate");
    const causes: readonly unknown[] = error.errors;
    expect(causes).toHaveLength(2);
    expect(String(causes[0])).toContain("Podman start isolation unit");
    expect(String(causes[1])).toContain("Podman unit removal");
    expect((await podmanArgs(state)).match(/\nrm\n/g)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: lease-wide kill loses the underlying Podman removal error.
test("whole-unit kill preserves the Podman error", async () => {
  const state = await harness({ removeFailure: true });
  try {
    const unit = await createLease(state, "terminal");
    expect(await rejectionReason(unit.kill())).toContain(
      "Podman unit removal failed with exit code 125",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a native timer overflow bypasses the executor's long deadline and its watchdog grace.
test("a long lease deadline does not fire the watchdog immediately", async () => {
  const state = await harness({ delaySeconds: 0.1 });
  try {
    const unit = await createLease(state, "terminal");
    const child = await unit.spawn(
      spawnOptions({
        argv: ["sleep-long"],
        limits: { ...limits, timeoutS: 3_000_000 },
      }),
    );
    expect(await child.exited).toEqual({ rc: 0, cpuS: 0, peakRssKiB: 0 });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: both the raw stream and structured exec reap a check after normal foreground exit.
test("structured exec reaps a completed check once", async () => {
  const state = await harness();
  try {
    const unit = await createLease(state, "check");
    expect(await run(unit, "check")).toMatchObject({
      ok: true,
      result: { rc: 0, timedOut: false },
      outputLimited: false,
      retireSlot: false,
    });
    expect((await podmanArgs(state)).match(/\nstop\n/g)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: structured exec treats a rejected reap as a successful unit kill.
test("structured exec retires a slot when the check reap fails", async () => {
  const state = await harness({ reapFailure: true });
  try {
    const unit = await createLease(state, "check");
    expect(await run(unit, "check")).toEqual({
      ok: false,
      error: { code: "unavailable", sshExit: 69, message: "Execution unavailable" },
      outputLimited: false,
      retireSlot: true,
    });
    expect((await podmanArgs(state)).match(/\nstop\n/g)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a rejected terminal invocation stop is swallowed instead of retiring the slot.
test("structured exec retires a slot when a terminal stop fails", async () => {
  const state = await harness({ cleanupToolMissing: true, reapFailure: true });
  try {
    const unit = await createLease(state, "terminal");
    const aborted = new AbortController();
    expect(
      await run(unit, "terminal", {
        disconnect: aborted.signal,
        onStdout: () => {
          aborted.abort();
        },
      }),
    ).toEqual({
      ok: false,
      error: { code: "unavailable", sshExit: 69, message: "Execution unavailable" },
      outputLimited: false,
      retireSlot: true,
    });
    expect(await podmanArgs(state)).toContain("cgroup.kill");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: killUnit returning false is treated as a successful lease-wide stop.
test("structured exec retires a slot when terminal whole-unit removal fails", async () => {
  const state = await harness({ removeFailure: true });
  try {
    const unit = await createLease(state, "terminal");
    const aborted = new AbortController();
    aborted.abort("lease_invalid");
    expect(await run(unit, "terminal", { signal: aborted.signal })).toEqual({
      ok: false,
      error: { code: "lease_invalid", sshExit: 65, message: "Invalid lease" },
      outputLimited: false,
      retireSlot: true,
    });
    expect(await podmanArgs(state)).toContain("\nrm\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: adopting an existing directory, creating outside the per-lease root, or provisioning a nonempty workspace.
test("creates an empty lease workspace exclusively", async () => {
  const state = await harness();
  try {
    const backend: IsolationBackend = state.backend;
    expect(typeof backend.createWorkspace).toBe("function");
    if (backend.createWorkspace === undefined) throw new Error("missing Linux createWorkspace");
    const path = await backend.createWorkspace(leaseId);
    expect(path).toBe(join(state.root, "workspaces", leaseId));
    expect(await readdir(path)).toEqual([]);
    expect(await rejectionReason(backend.createWorkspace(leaseId))).toContain(
      "could not be created",
    );
    expect(await rejectionReason(backend.createWorkspace("../outside"))).toContain(
      "invalid lease id",
    );
    await (await createLease(state, "terminal", { workspaceRoot: path })).cleanup();
  } finally {
    await cleanup(state.root);
  }
});
