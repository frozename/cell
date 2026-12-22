import type { ExecOptions, IsolationUnit, StructuredExecResult } from "@cell/executor";

import { backendsForPlatform } from "@cell/backends";
import { runStructuredExec, selectBackend } from "@cell/executor";
import { afterAll, beforeAll, expect } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  createBackendFixture,
  image,
  limits,
  podman,
  root,
  workspaceRoot,
} from "./backend-fixture.js";
import { verifyLeaseRuntime } from "./lease-runtime-case.js";

const { backend, cleanup, leases, setup, test } = await createBackendFixture();

beforeAll(setup, 60_000);
afterAll(cleanup, 120_000);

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
  readonly disconnect?: AbortSignal;
  readonly clock?: ExecOptions["clock"];
  readonly onStdout?: (stdout: string) => void;
  readonly onStderr?: (stderr: string) => void;
}

async function runInLease(
  unit: IsolationUnit,
  kind: LeaseKind,
  run: ExecutorRun,
): Promise<{
  readonly result: StructuredExecResult;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}> {
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  const result = await runStructuredExec(
    {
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
      signal: new AbortController().signal,
      stdout: (bytes): void => {
        stdout.push(bytes);
        run.onStdout?.(Buffer.concat(stdout).toString());
      },
      stderr: (bytes): void => {
        stderr.push(bytes);
        run.onStderr?.(Buffer.concat(stderr).toString());
      },
      ...(run.clock === undefined ? {} : { clock: run.clock }),
    },
    run.disconnect,
  );
  return { result, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

// Kills: omitting the output cap or its result flag, framing stderr, or skipping the unit reap.
test("selected rootless check lease caps output and reaps the unit", async () => {
  const leaseId = "executor-check";
  const unit = await executorLease(leaseId, "check");
  const run = await runInLease(unit, "check", {
    execId: "quota",
    argv: ["/bin/sh", "-c", "touch /tmp/before-reap; head -c 4096 /dev/zero; exit 7"],
  });
  expect(run.result).toMatchObject({
    ok: true,
    result: { rc: 7, timedOut: false },
    outputLimited: true,
    retireSlot: false,
  });
  expect(run.stdout).toEqual(Buffer.alloc(128));
  expect(run.stderr.byteLength).toBe(0);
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

// Kills: depending on the backend backstop for timeout, dropping child stderr, or framing it.
test("selected rootless check lease reports timeout separately from stderr", async () => {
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
    onStderr: (stderr): void => {
      if (stderr === "bun test v1.4.3\n") expire();
    },
  });
  expect(run.result).toMatchObject({
    ok: true,
    result: { rc: 124, secs: 300, timedOut: true },
    outputLimited: false,
    retireSlot: false,
  });
  expect(run.stderr.toString()).toBe("bun test v1.4.3\n");
}, 60_000);

function disconnectOnReady(unit: IsolationUnit): ReturnType<typeof runInLease> {
  const controller = new AbortController();
  return runInLease(unit, "terminal", {
    execId: "disconnect",
    argv: ["/bin/sh", "-c", "echo $$ >/workspace/current.pid; printf ready; exec sleep 30"],
    disconnect: controller.signal,
    onStdout: (stdout): void => {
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
  expect(prior.result).toMatchObject({ ok: true, result: { rc: 0 }, retireSlot: false });
  expect((await disconnectOnReady(unit)).result).toMatchObject({
    ok: false,
    error: { code: "unavailable", sshExit: 69 },
    retireSlot: false,
  });
  const proof = await runInLease(unit, "terminal", {
    execId: "proof",
    argv: [
      "/bin/sh",
      "-c",
      'kill -0 $(cat prior.pid) && cur=$(cat current.pid) && ! kill -0 "$cur" 2>/dev/null',
    ],
  });
  expect(proof.result).toMatchObject({ ok: true, result: { rc: 0 }, retireSlot: false });
}, 60_000);

// Kills: failed targeted proof and failed recovery leave the terminal lease serving.
test("selected rootless terminal lease retires when neither targeted stop nor recovery succeeds", async () => {
  const podmanPath = join(await mkdtemp(join(root, "failed-stop-")), "podman");
  await writeFile(
    podmanPath,
    `#!/bin/sh
if [ -f "$0.armed" ]; then
  for arg in "$@"; do
    case "$arg" in */cgroup.kill*) exit 125 ;; esac
  done
fi
if [ -f "$0.armed" ] && [ "$5" = stop ]; then
  /usr/bin/podman "$@" && : > "$0.stopped"
  exit $?
fi
if [ -f "$0.stopped" ] && [ "$5" = start ]; then exit 125; fi
exec /usr/bin/podman "$@"
`,
    { mode: 0o755 },
  );
  const unit = await executorLease("executor-stop-failure", "terminal", podmanPath);
  try {
    await writeFile(`${podmanPath}.armed`, "");
    const run = await disconnectOnReady(unit);
    expect(run.stdout.toString()).toBe("ready");
    expect(run.result).toEqual({
      ok: false,
      error: { code: "unavailable", sshExit: 69, message: "Execution unavailable" },
      outputLimited: false,
      retireSlot: true,
    });
    expect(run.stderr.byteLength).toBe(0);
    expect(await Bun.file(`${podmanPath}.stopped`).exists()).toBe(true);
    expect(
      (await runInLease(unit, "terminal", { execId: "after-failure", argv: ["true"] })).result,
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });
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
