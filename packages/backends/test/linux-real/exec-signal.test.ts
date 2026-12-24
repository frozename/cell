import type { CommandResult } from "@cell/backends";

import { afterAll, beforeAll, expect } from "bun:test";
import { join } from "node:path";

import { createBackendFixture, limits, workspaceRoot } from "./backend-fixture.js";

const { backend, cleanup, setup, startLease, test } = await createBackendFixture({
  execSignals: true,
});

beforeAll(setup, 60_000);
afterAll(cleanup, 120_000);

function run(leaseId: string, execId: string, script: string): Promise<CommandResult> {
  return backend.execUnit({
    leaseId,
    execId,
    argv: ["/bin/sh", "-c", script],
    cwd: ".",
    env: {},
    stdin: null,
    limits: { ...limits, timeoutS: 25 },
    signal: new AbortController().signal,
  });
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() >= deadline) throw new Error(`workload did not create ${path}`);
    await Bun.sleep(20);
  }
}

// Kills: leaving SIGINT ignored in the payload, signalling the wrapper instead of the payload
// group, or reporting the exec's status as anything other than the signal death.
test("SIGINT ends the live exec with rc 130", async () => {
  const lease = "signal-interrupt";
  await startLease(lease, "terminal");
  const running = run(lease, "interrupted", "echo ready > interrupted.ready; exec sleep 30");
  await waitForFile(join(workspaceRoot, lease, "interrupted.ready"));
  expect(await backend.signalInvocation(lease, "interrupted", "SIGINT")).toBe(true);
  const result = await running;
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(130);
  expect(await backend.signalInvocation(lease, "interrupted", "SIGINT")).toBe(false);
}, 60_000);

// Kills: resolving a finished exec's target to the process group that replaced it.
test("a signal for an earlier exec never reaches a later one", async () => {
  const lease = "signal-later";
  await startLease(lease, "terminal");
  expect((await run(lease, "earlier", "exit 0")).code).toBe(0);
  const later = run(lease, "later", "echo ready > later.ready; sleep 2; printf survived");
  await waitForFile(join(workspaceRoot, lease, "later.ready"));
  expect(await backend.signalInvocation(lease, "earlier", "SIGKILL")).toBe(false);
  const result = await later;
  expect(result.code).toBe(0);
  expect(new TextDecoder().decode(result.stdout)).toBe("survived");
}, 60_000);
