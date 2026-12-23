import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  type StreamingCommandResult,
} from "#linux-backend";

import { cleanup, harness, limits, rejectionReason } from "./harness.js";

const leaseId = "direct-abort";
const args = {
  leaseId,
  execId: "invocation",
  argv: ["tool"] as const,
  cwd: ".",
  env: { CI: "1" },
  stdin: null,
  limits,
  signal: new AbortController().signal,
};

type State = Awaited<ReturnType<typeof harness>>;

async function open({ backend, root }: State, kind: "terminal" | "check"): Promise<void> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await backend.createLease({ leaseId, kind, limits, workspaceRoot });
}

async function drained(child: Promise<StreamingCommandResult>): Promise<void> {
  const { stdout, stderr, exited } = await child;
  await Promise.all([
    new Response(stdout).arrayBuffer(),
    new Response(stderr).arrayBuffer(),
    exited,
  ]);
}

const unitInspect = "{{.Id}} {{.State.Pid}}";

// Kills: a whole-unit direct exec aborted before launch reaching the Podman client, which rejects
// with an AbortError instead of the pre-launch cancellation every other kind and path reports, or
// launching a client for an aborted exec, or keeping its exec id reserved.
test.each([
  ["check", "spawnIn"],
  ["check", "spawnInStream"],
  ["terminal", "spawnIn"],
  ["terminal", "spawnInStream"],
] as const)(
  "a %s lease's %s aborted before launch is cancelled before launch",
  async (kind, spawn) => {
    const state = await harness();
    try {
      await open(state, kind);
      const request = { ...args, signal: AbortSignal.abort() };
      // A stream that wrongly launches is drained before cleanup removes the fake root under it,
      // so its exit cleanup cannot fail the next row instead of this one.
      const aborted =
        spawn === "spawnIn"
          ? state.backend.spawnIn(request)
          : drained(state.backend.spawnInStream(request));
      expect(await rejectionReason(aborted)).toBe("Error: invocation cancelled before launch");
      expect(await readFile(state.argvLog, "utf8")).not.toContain("\nexec\n");
      expect((await state.backend.spawnIn(args)).code).toBe(0);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: an exec whose own placement failed returning the interrupted result because its caller
// aborted only after the client had exited, which hid the failure behind an abort it never caused.
test.each(["spawnIn", "spawnInStream"] as const)(
  "%s reports its own placement failure when the abort lands after the client exited",
  async (spawn) => {
    const abort = new AbortController();
    let inspectFails = true;
    const state = await harness({
      internals: {
        run: async (request: CommandRequest): Promise<CommandResult> => {
          const result = await runPodmanProcess(request);
          if (inspectFails && request.argv.includes(unitInspect)) {
            inspectFails = false;
            return { ...result, code: 125 };
          }
          // The failed placement stops the client, and its exit cleanup restarts the unit.
          if (request.argv[5] === "stop") abort.abort();
          return result;
        },
      },
    });
    let exited: Promise<string> | undefined;
    try {
      await open(state, "terminal");
      const request = { ...args, limits: { ...limits, timeoutS: 30 }, signal: abort.signal };
      exited = rejectionReason(
        spawn === "spawnIn"
          ? state.backend.spawnIn(request)
          : drained(state.backend.spawnInStream(request)),
      );
      expect(await exited).toContain("invocation placement unavailable");
      expect(inspectFails).toBe(false);
      expect(abort.signal.aborted).toBe(true);
      expect(await readFile(state.argvLog, "utf8")).toContain("\nstop\n");
      expect((await state.backend.spawnIn({ ...args, execId: "after-failure" })).code).toBe(0);
    } finally {
      abort.abort();
      await exited;
      await cleanup(state.root);
    }
  },
);
