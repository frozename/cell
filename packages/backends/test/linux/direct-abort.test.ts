import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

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
      const aborted = state.backend[spawn]({ ...args, signal: AbortSignal.abort() });
      expect(await rejectionReason(aborted)).toBe("Error: invocation cancelled before launch");
      expect(await readFile(state.argvLog, "utf8")).not.toContain("\nexec\n");
      expect((await state.backend.spawnIn(args)).code).toBe(0);
    } finally {
      await cleanup(state.root);
    }
  },
);
