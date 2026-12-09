import type { SandboxKind } from "@cell/contract";
import type {
  ExecResult,
  IsolationBackend,
  IsolationSpawnOptions,
  IsolationUnit,
} from "@cell/executor";

import { runExec } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

const leaseId = "executor-lease";
const execId = "executor-invocation";
type State = Awaited<ReturnType<typeof harness>>;

async function createLease(
  state: State,
  kind: SandboxKind,
  workspaceRoot = join(state.root, "workspaces", leaseId),
): Promise<IsolationUnit> {
  const backend: IsolationBackend = state.backend;
  expect(typeof backend.createLease).toBe("function");
  if (backend.createLease === undefined) throw new Error("missing Linux createLease");
  return await backend.createLease({ leaseId, kind, limits, workspaceRoot });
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
      `\n${join(state.root, "workspaces", leaseId)}:/workspace:U,nosuid,nodev\n`,
    );
    expect(created).toContain("\n--pids-limit\n64\n--memory\n4g\n--cpus\n2\n");
    expect(created.indexOf("\nstart\ncell-executor-lease\n")).toBeGreaterThan(
      created.indexOf(image),
    );
    await unit.cleanup();
    await unit.cleanup();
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
    expect(await rejectionReason(createLease(state, "terminal", state.root))).toContain(
      "workspace root",
    );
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
    expect(await podmanArgs(state)).toContain("\n--workdir\n/workspace/sub\n--env\nCI\n");
    const marker = createHash("sha256").update(execId).digest("hex");
    expect(await Bun.file(state.envLog).text()).toContain(
      `SANDBOX_INVOCATION=cell-exec-${marker}\0`,
    );
    await unit.kill(execId);
    expect(await podmanArgs(state)).toContain(`\ncell-reap\ncell-exec-${marker}\n`);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: abort while spawn is pending still launches the Podman exec.
test("an aborted launch never reaches Podman", async () => {
  const state = await harness();
  try {
    const unit = await createLease(state, "terminal");
    const abort = new AbortController();
    const child = unit.spawn(spawnOptions({ signal: abort.signal }));
    abort.abort();
    expect(await rejectionReason(child)).toContain("invocation cancelled before launch");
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
      expect(await rejectionReason(unit.kill(execId))).toBe("resolved");
      expect(await rejectionReason(unit.kill())).toBe("resolved");
      const log = await podmanArgs(state);
      expect(log.match(/\nrestart\n--time\n0\ncell-executor-lease\n/g)).toHaveLength(2);
      expect(log).not.toContain("\nrm\n");
      expect(log).not.toContain("\ncell-reap\n");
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
      expect(log).not.toContain("\nrestart\n");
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
    onStdout?: () => void;
    onStderr?: (bytes: Uint8Array) => void;
    outputMaxBytes?: number;
  } = {},
): Promise<ExecResult> {
  return runExec({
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
  });
}

// Kills: the backend clips payload before runExec can classify a reserved stderr prefix at the cap.
test("runExec owns the output quota and reserved-prefix classification", async () => {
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
    ).toEqual({ sshExit: 0, retireSlot: false });
    expect(stderr.join("")).toStartWith("\\@@SA\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 0 ");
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

// Kills: both the raw stream and runExec restart a check after normal foreground exit.
test("runExec reaps a completed check once", async () => {
  const state = await harness();
  try {
    const unit = await createLease(state, "check");
    expect(await run(unit, "check")).toEqual({ sshExit: 0, retireSlot: false });
    expect((await podmanArgs(state)).match(/\nrestart\n/g)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a rejected reap is treated as a successful unit kill by runExec.
test("runExec retires a slot when the check reap fails", async () => {
  const state = await harness({ reapFailure: true });
  try {
    const unit = await createLease(state, "check");
    expect(await run(unit, "check")).toEqual({ sshExit: 69, retireSlot: true });
    expect((await podmanArgs(state)).match(/\nrestart\n/g)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a rejected terminal invocation stop is swallowed instead of retiring the slot.
test("runExec retires a slot when a terminal stop fails", async () => {
  const state = await harness({ cleanupToolMissing: true });
  try {
    const unit = await createLease(state, "terminal");
    const aborted = new AbortController();
    expect(
      await run(unit, "terminal", {
        signal: aborted.signal,
        onStdout: () => {
          aborted.abort();
        },
      }),
    ).toEqual({ sshExit: 69, retireSlot: true });
    expect(await podmanArgs(state)).toContain("\ncell-reap\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: killUnit returning false is treated as a successful lease-wide stop.
test("runExec retires a slot when terminal whole-unit removal fails", async () => {
  const state = await harness({ removeFailure: true });
  try {
    const unit = await createLease(state, "terminal");
    const aborted = new AbortController();
    aborted.abort("lease_invalid");
    expect(await run(unit, "terminal", { signal: aborted.signal })).toEqual({
      sshExit: 65,
      retireSlot: true,
    });
    expect(await podmanArgs(state)).toContain("\nrm\n");
  } finally {
    await cleanup(state.root);
  }
});
