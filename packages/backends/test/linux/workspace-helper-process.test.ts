import type {
  ArchiveEntry,
  IsolationUnit,
  PrepareWorkspacePublication,
  WorkspaceApplier,
} from "@cell/executor";

import { SyncLeaseInvalid, SyncReject, SyncUnavailable } from "@cell/executor";
import { expect, mock, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { signalGroup, WorkspaceHelperUnproven } from "#linux-workspace-helper-process";

import { cleanup, failure, harness, limits, rejectionReason } from "./harness.js";

function signalFailure(code: string): Error {
  return Object.assign(new Error("signal failed"), { code });
}

// Kills: treating ESRCH as unproven or sending the signal to the leader PID instead of the group.
test("signalGroup accepts ESRCH without waiting for the leader", async () => {
  const { promise } = Promise.withResolvers<undefined>();
  const sendSignal = mock((_pid: number, _signal: "SIGTERM" | "SIGKILL" | 0) => {
    throw signalFailure("ESRCH");
  });
  await signalGroup(123, "SIGTERM", promise, { sendSignal });
  expect(sendSignal.mock.calls).toEqual([[-123, "SIGTERM"]]);
});

// Kills: rejecting Darwin EPERM even when the helper has stopped and the group is gone.
test("signalGroup accepts Darwin EPERM once the leader exits and the group is gone", async () => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const sendSignal = mock((_pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => {
    if (signal === 0) throw signalFailure("ESRCH");
    queueMicrotask(() => {
      resolve(undefined);
    });
    throw signalFailure("EPERM");
  });
  await signalGroup(123, "SIGTERM", promise, { sendSignal, platform: "darwin" });
  expect(sendSignal.mock.calls).toEqual([
    [-123, "SIGTERM"],
    [-123, 0],
  ]);
});

// Kills: accepting Darwin EPERM before the helper has stopped.
test("signalGroup rejects Darwin EPERM while the leader is live", async () => {
  const { promise } = Promise.withResolvers<undefined>();
  const sendSignal = mock((_pid: number, _signal: "SIGTERM" | "SIGKILL" | 0) => {
    throw signalFailure("EPERM");
  });
  const result = await signalGroup(123, "SIGKILL", promise, {
    sendSignal,
    platform: "darwin",
  }).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(WorkspaceHelperUnproven);
  expect(sendSignal.mock.calls).toEqual([[-123, "SIGKILL"]]);
});

// Kills: treating leader exit or an inconclusive probe as proof the group is gone.
test.each(["success", "EPERM"] as const)(
  "signalGroup rejects Darwin EPERM when the group probe returns %s",
  async (probe) => {
    const sendSignal = mock((_pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => {
      if (signal !== 0 || probe === "EPERM") throw signalFailure("EPERM");
    });
    const result = await signalGroup(123, "SIGTERM", Promise.resolve(), {
      sendSignal,
      platform: "darwin",
    }).catch((error: unknown) => error);
    expect(result).toBeInstanceOf(WorkspaceHelperUnproven);
    expect(sendSignal.mock.calls).toEqual([
      [-123, "SIGTERM"],
      [-123, 0],
    ]);
  },
);

// Kills: retrying a non-EPERM signal error or enabling the Darwin EPERM recovery on Linux.
test.each([
  ["darwin", "EINVAL"],
  ["linux", "EPERM"],
] as const)("signalGroup rejects %s %s even after leader exit", async (platform, code) => {
  const sendSignal = mock((_pid: number, signal: "SIGTERM" | "SIGKILL" | 0) => {
    throw signalFailure(signal === 0 ? "ESRCH" : code);
  });
  const result = await signalGroup(123, "SIGTERM", Promise.resolve(), {
    sendSignal,
    platform,
  }).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(WorkspaceHelperUnproven);
  expect(sendSignal.mock.calls).toEqual([[-123, "SIGTERM"]]);
});

interface TestLease {
  readonly workspace: string;
  readonly unit: IsolationUnit;
  readonly applier: WorkspaceApplier;
}

async function setup(
  script?: string,
  timeoutMs?: number,
): Promise<Awaited<ReturnType<typeof harness>> & TestLease> {
  const state = await harness({
    workspaceSync: true,
    ...(script === undefined ? {} : { workspaceHelperScript: script }),
    ...(timeoutMs === undefined ? {} : { workspaceStagingTimeoutMs: timeoutMs }),
  });
  try {
    const workspace = join(state.root, "workspaces", "lease");
    await mkdir(workspace);
    const unit = await state.backend.createLease({
      kind: "terminal",
      leaseId: "lease",
      limits,
      workspaceRoot: workspace,
    });
    const applier: WorkspaceApplier | undefined = unit.workspaceApplier;
    if (applier === undefined) throw new Error("missing workspace applier");
    return { ...state, workspace, unit, applier };
  } catch (error) {
    await cleanup(state.root);
    throw error;
  }
}

function spawnNormal(unit: IsolationUnit, execId = "exec"): ReturnType<IsolationUnit["spawn"]> {
  return unit.spawn({
    execId,
    argv: ["tool"],
    cwd: ".",
    env: {},
    limits,
    signal: new AbortController().signal,
    stdin: new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.close();
      },
    }),
  });
}

async function workerPid(path: string): Promise<string> {
  const deadline = performance.now() + 2_000;
  do {
    const pid = await readFile(path, "utf8").catch(() => "");
    if (/^[1-9][0-9]*$/.test(pid)) return pid;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error("test worker did not start");
}

const stubbornWorker = `/bin/sh -c '
  trap "" TERM
  printf "." > "$1/heartbeat"
  printf "%s" "$$" > "$1/worker.pid"
  while [ ! -f "$1/stop-worker" ]; do
    printf "." >> "$1/heartbeat"
    /bin/sleep 0.05
  done
' sh "$7" & wait`;

// Kills: waiting indefinitely on EOF, or killing only the Podman wrapper rather than its worker.
test.each(["release", "reap", "stop"] as const)(
  "bounded helper escalation unblocks %s",
  async (action) => {
    const state = await setup(stubbornWorker);
    if (action === "stop") await (await spawnNormal(state.unit, "completed")).exited;
    const cancellation = new AbortController();
    const applied = state.applier
      .removeEntries(["old"], cancellation.signal)
      .catch((error: unknown) => error);
    try {
      expect(await workerPid(join(state.workspace, "worker.pid"))).toMatch(/^[1-9][0-9]*$/);
      const started = performance.now();
      if (action === "release") await state.unit.cleanup();
      else if (action === "reap") await state.backend.reap("lease");
      else await state.backend.stopInvocation("lease", "completed");
      expect(performance.now() - started).toBeLessThan(3_000);
      expect(await applied).toBeInstanceOf(SyncLeaseInvalid);
      const heartbeat = join(state.workspace, "heartbeat");
      const last = await readFile(heartbeat, "utf8");
      await Bun.sleep(150);
      expect(await readFile(heartbeat, "utf8")).toBe(last);
      const commands = (await readFile(state.argvLog, "utf8")).split("\n");
      const teardown = action === "release" ? "rm" : action === "reap" ? "stop" : "cgroup.kill";
      expect(commands.indexOf("unpause")).toBeGreaterThan(commands.indexOf("unshare"));
      expect(
        commands.findIndex((arg) =>
          action === "stop" ? arg.includes(teardown) : arg === teardown,
        ),
      ).toBeGreaterThan(commands.indexOf("unpause"));
    } finally {
      await writeFile(join(state.workspace, "stop-worker"), "");
      cancellation.abort();
      await applied;
      await cleanup(state.root);
    }
  },
  5_000,
);

// Kills: reusing the management timeout instead of starting the configured staging deadline.
test("the configured deadline aborts staging before publication", async () => {
  const state = await setup("/bin/sleep 0.65; exit 23", 100);
  const abort = new AbortController();
  try {
    await writeFile(join(state.workspace, "old"), "old");
    const started = performance.now();
    expect(await rejectionReason(state.applier.removeEntries(["old"], abort.signal))).toContain(
      "staging timed out",
    );
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(await readFile(join(state.workspace, "old"), "utf8")).toBe("old");
    expect((await (await spawnNormal(state.unit)).exited).rc).toBe(0);
  } finally {
    abort.abort();
    await cleanup(state.root);
  }
}, 4_000);

// Kills: dropping the staging deadline check in resolveBackendSettings (or validating only the
// inspection deadline), so a zero, negative, fractional or NaN staging timeout is accepted at
// construction; the harness then resolves instead of rejecting with the staging deadline message.
test.each([0, -1, 1.5, Number.NaN])(
  "rejects a staging timeout of %s at construction",
  async (timeout) => {
    expect(await rejectionReason(harness({ workspaceStagingTimeoutMs: timeout }))).toContain(
      "workspace staging deadline must be a positive integer",
    );
  },
);

// The configured staging deadline, sized so a slow hosted runner can spawn the
// helper and reach the ready byte within it (300 ms was observed too short on a
// hosted macOS runner).
const HELPER_STARTUP_ALLOWANCE_MS = 1_500;
// The worker keeps running this long past a full deadline after signalling ready,
// so publication always ends after the staging deadline has expired. This holds
// however quickly the ready byte arrives, because the wait alone is longer than
// the deadline.
const PUBLICATION_BEYOND_DEADLINE_MS = 500;

// Kills: keeping the staging deadline armed while the worker publishes or the manifest commits.
test("publication and manifest commit may run beyond the staging deadline", async () => {
  const state = await setup(undefined, HELPER_STARTUP_ALLOWANCE_MS);
  try {
    const signal = new AbortController().signal;
    if (state.applier.applyBatch === undefined) throw new Error("missing transaction support");
    let committed = false;
    const result = await failure(
      state.applier.applyBatch(
        ["old"],
        [],
        signal,
        async (): ReturnType<PrepareWorkspacePublication> => {
          await Bun.sleep(HELPER_STARTUP_ALLOWANCE_MS + PUBLICATION_BEYOND_DEADLINE_MS);
          return {
            admit: () => true,
            commit: async (active): Promise<void> => {
              expect(active.aborted).toBe(false);
              expect((await readFile(state.argvLog, "utf8")).match(/^unpause$/gm)).toBeNull();
              committed = true;
            },
          };
        },
      ),
    );
    expect(result).toBeUndefined();
    expect(committed).toBe(true);
    expect((await readFile(state.argvLog, "utf8")).match(/^unpause$/gm)).toEqual(["unpause"]);
  } finally {
    await cleanup(state.root);
  }
}, 10_000);

// Kills: mapping helper exit 22 to a generic infrastructure failure.
test("helper cancellation exits as lease invalid even when the incoming signal is live", async () => {
  const state = await setup("exit 22");
  try {
    const signal = new AbortController().signal;
    expect(await failure(state.applier.removeEntries(["old"], signal))).toBeInstanceOf(
      SyncLeaseInvalid,
    );
    expect(signal.aborted).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: ignoring diagnostics, exposing them in the top-level message, or buffering stderr without a cap.
test("operational worker failures retain bounded stderr as an internal diagnostic", async () => {
  const state = await setup(
    "printf 'workspace filesystem: EIO' >&2; /usr/bin/head -c 6000 /dev/zero | /usr/bin/tr '\\000' x >&2; exit 23",
  );
  try {
    const error = await failure(state.applier.removeEntries(["old"]));
    expect(error).toBeInstanceOf(SyncUnavailable);
    expect(error).toHaveProperty("cause", "workspace filesystem: EIO".padEnd(4096, "x"));
    expect(error).toHaveProperty("message", "Linux workspace helper could not complete the batch");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: retiring on pause failure or invoking the worker despite unsuccessful pause.
test("failed pause leaves the lease usable and performs no work", async () => {
  const state = await setup();
  try {
    await writeFile(join(state.root, "pause-fail"), "");
    await writeFile(join(state.workspace, "old"), "before");
    expect(await failure(state.applier.removeEntries(["old"]))).toBeInstanceOf(SyncUnavailable);
    expect(await readFile(join(state.workspace, "old"), "utf8")).toBe("before");
    expect(await readFile(state.argvLog, "utf8")).not.toMatch(/^(?:unshare|unpause)$/m);
    expect((await (await spawnNormal(state.unit)).exited).rc).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: losing the batch failure when unpause also fails, or failing to retire after unsuccessful unpause.
test("unpause failure retires the lease and preserves the original rejection", async () => {
  const state = await setup("exit 20");
  try {
    await writeFile(join(state.root, "unpause-fail"), "");
    expect(await failure(state.applier.removeEntries(["old"]))).toBeInstanceOf(SyncReject);
    expect(await rejectionReason(spawnNormal(state.unit))).toContain("slot must be retired");
    expect((await readFile(state.argvLog, "utf8")).match(/^unpause$/gm)).toEqual(["unpause"]);
  } finally {
    await state.unit.cleanup();
    await cleanup(state.root);
  }
});

// Kills: swallowing unpause failure after a successful batch.
test("unpause failure alone rejects the operation and retires the lease", async () => {
  const state = await setup();
  try {
    await writeFile(join(state.root, "unpause-fail"), "");
    const old: ArchiveEntry = {
      type: "file",
      path: "new",
      size: 0,
      data: new Uint8Array(),
      mtime: "1",
      mode: 0o600,
      sparse: false,
    };
    expect(await failure(state.applier.installEntries([old]))).toBeInstanceOf(SyncUnavailable);
    expect(await readFile(join(state.workspace, "new"), "utf8")).toBe("");
    expect(await rejectionReason(spawnNormal(state.unit))).toContain("slot must be retired");
  } finally {
    await state.unit.cleanup();
    await cleanup(state.root);
  }
});

// Kills: resuming detached workspace writers when helper termination was not proven.
test("an unproven workspace transaction stays paused until teardown", async () => {
  const state = await setup();
  try {
    const signal = new AbortController().signal;
    if (state.applier.applyBatch === undefined) throw new Error("missing transaction support");
    const unproven = new WorkspaceHelperUnproven("could not prove helper exit");
    expect(
      await failure(state.applier.applyBatch([], [], signal, () => Promise.reject(unproven))),
    ).toBe(unproven);
    const log = await readFile(state.argvLog, "utf8");
    expect(log.match(/^pause$/gm)).toEqual(["pause"]);
    expect(log).not.toMatch(/^unpause$/m);
    expect(await rejectionReason(spawnNormal(state.unit))).toContain("slot must be retired");
    await state.unit.cleanup();
    expect(await readFile(state.argvLog, "utf8")).toMatch(/^rm$/m);
  } finally {
    await state.unit.cleanup();
    await cleanup(state.root);
  }
});

// Kills: sweeping a batch while its helper exit is unproven.
test("an unproven helper failure does not sweep staging", async () => {
  const state = await setup("printf '\\002'; /bin/cat >/dev/null");
  try {
    if (state.applier.applyBatch === undefined) throw new Error("missing transaction support");
    const unproven = new WorkspaceHelperUnproven("unproven exit");
    expect(
      await failure(
        state.applier.applyBatch(["old"], [], new AbortController().signal, () =>
          Promise.reject(unproven),
        ),
      ),
    ).toBe(unproven);
    expect(await readFile(state.argvLog, "utf8")).not.toMatch(/^sweep$/m);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: skipping the sweep after abort or replacing the abort error with sweep failure.
test("a failed sweep preserves the abort error", async () => {
  const state = await harness({
    workspaceSync: true,
    workspaceHelperScript: "/bin/sleep 0.3; exit 23",
    workspaceSweepScript: "exit 23",
    workspaceStagingTimeoutMs: 500,
  });
  try {
    const workspace = join(state.root, "workspaces", "lease");
    await mkdir(workspace);
    const unit = await state.backend.createLease({
      kind: "terminal",
      leaseId: "lease",
      limits,
      workspaceRoot: workspace,
    });
    if (unit.workspaceApplier === undefined) throw new Error("missing workspace applier");
    const abort = new AbortController();
    const applied = failure(unit.workspaceApplier.removeEntries(["old"], abort.signal));
    await Bun.sleep(100);
    abort.abort();
    expect(await applied).toBeInstanceOf(SyncLeaseInvalid);
    expect((await readFile(state.argvLog, "utf8")).match(/^sweep$/gm)).toEqual(["sweep"]);
  } finally {
    await cleanup(state.root);
  }
});
