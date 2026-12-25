import type { SandboxKind } from "@cell/contract";
import type { IsolationUnit, StructuredExecResult } from "@cell/executor";

import { runStructuredExec } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, FAKE_LOG_WAIT_MS, harness, limits } from "./harness.js";

const leaseId = "restart-client";
const TOOL = "late-tool";

type State = Awaited<ReturnType<typeof harness>>;

/**
 * Holds the exec client of `late-tool` before the fake Podman records or runs anything for it, as
 * a client that has started but not yet reached the engine, until the client is let go.
 */
async function holdClient({ root }: State, prelude: string): Promise<void> {
  await writeFile(
    join(root, "podman-hook"),
    `case "$*" in *${TOOL}*)
      ${prelude}
      : > '${root}/client-started'
      while [ ! -f '${root}/client-go' ]; do /bin/sleep 0.01; done ;;
    esac\n`,
  );
}

async function clientStarted({ root }: State): Promise<void> {
  const deadline = Date.now() + FAKE_LOG_WAIT_MS;
  while (!(await Bun.file(join(root, "client-started")).exists())) {
    if (Date.now() >= deadline) throw new Error("the exec client never started");
    await Bun.sleep(10);
  }
}

async function open({ backend, root }: State, kind: SandboxKind): Promise<IsolationUnit> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  return await backend.createLease({ leaseId, kind, limits, workspaceRoot });
}

/** Runs one exec through the executor and reports its client's exit beside its result. */
function execute(
  unit: IsolationUnit,
  kind: SandboxKind,
  tool: string,
  timeoutS: number,
  signal: AbortSignal,
): { readonly result: Promise<StructuredExecResult>; readonly client: () => Promise<unknown> } {
  let client: Promise<unknown> = Promise.resolve();
  const result = runStructuredExec({
    args: {
      execId: `exec-${tool}`,
      argv: [tool],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS,
      outputMaxBytes: limits.outputMaxBytes,
    },
    unit: {
      kill: (execId) => unit.kill(execId),
      cleanup: () => unit.cleanup(),
      spawn: async (options) => {
        const child = await unit.spawn(options);
        client = child.exited.catch(() => undefined);
        return child;
      },
    },
    kind,
    limits: { ...limits, timeoutS: 30 },
    allowedEnv: new Set<string>(),
    isCredentialValue: () => false,
    signal,
    stdout: (): void => undefined,
    stderr: (): void => undefined,
  });
  return { result, client: () => client };
}

// Kills: restarting a check or build unit while the ended exec's client is still on its way to the
// engine, or without ending that client, either of which runs the workload in the restarted unit
// after its stop was reported as proven.
test.each([
  ["check", "cancelled", 30, ":"],
  ["build", "cancelled", 30, "trap '' TERM"],
  ["check", "timed out", 1, ":"],
] as const)(
  "a %s exec %s before its client reaches the engine never runs in the restarted unit",
  async (kind, end, timeoutS, prelude) => {
    const state = await harness({ workspaceSync: true });
    const caller = new AbortController();
    let exec: ReturnType<typeof execute> | undefined;
    try {
      const unit = await open(state, kind);
      await holdClient(state, prelude);
      exec = execute(unit, kind, TOOL, timeoutS, caller.signal);
      await clientStarted(state);
      if (end === "cancelled") caller.abort();
      expect((await exec.result).retireSlot).toBe(false);
      await writeFile(join(state.root, "client-go"), "");
      await exec.client();
      const recorded = (await readFile(state.argvLog, "utf8")).split("\n");
      expect(recorded.filter((argument) => argument === TOOL)).toEqual([]);
      const next = execute(unit, kind, "next-tool", 30, new AbortController().signal);
      expect(await next.result).toMatchObject({ ok: true, result: { rc: 0 }, retireSlot: false });
    } finally {
      await writeFile(join(state.root, "client-go"), "");
      await exec?.client();
      await cleanup(state.root);
    }
  },
  20_000,
);
