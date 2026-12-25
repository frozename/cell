import type { CommandResult } from "@cell/backends";

import { afterAll, beforeAll, expect } from "bun:test";
import { join } from "node:path";

import { createBackendFixture, limits, workspaceRoot } from "./backend-fixture.js";

const { backend, cleanup, setup, startLease, test } = await createBackendFixture({
  invocationMemoryPeak: true,
});

beforeAll(setup, 60_000);
afterAll(cleanup, 120_000);

function run(leaseId: string, execId: string, script: string): Promise<CommandResult> {
  return backend.execUnit({
    leaseId,
    execId,
    argv: ["/bin/sh", "-c", script],
    cwd: ".",
    env: { CI: "invocation-memory" },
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

/** Prints the cgroup of the invocation and of the unit's init, as the unit sees them. */
const GROUPS = `
  IFS= read -r own < /proc/self/cgroup
  IFS= read -r init < /proc/1/cgroup
  printf '%s %s' "$own" "$init"
`;

// Kills: an opt-in that leaves the unit's own processes in the unit cgroup, where the kernel
// refuses to give the invocation cgroups beside them a memory controller.
test("with the option a unit's own processes move to its home beside the invocation", async () => {
  const lease = "memory-peak-home";
  await startLease(lease, "terminal");
  const result = await run(lease, "groups", GROUPS);
  expect(result.code).toBe(0);
  expect(new TextDecoder().decode(result.stdout)).toMatch(
    /^0::\/invoke-[0-9a-f-]+ 0::\/cell-unit$/u,
  );
}, 60_000);

// Kills: reporting the unit-wide memory peak as an invocation's own, which charges a concurrent
// invocation's memory to an idle one, instead of reading its own invocation cgroup.
test("an idle invocation is not charged the memory peak of a concurrent one", async () => {
  const lease = "memory-peak-attribution";
  const workspace = join(workspaceRoot, lease);
  await startLease(lease, "terminal");
  // dd fills one 96 MiB buffer, so the invocation's peak is at least that; it then stays alive
  // beside the idle invocation, as a concurrent one does.
  const hungry = run(
    lease,
    "hungry",
    `
    dd if=/dev/zero of=/dev/null bs=96M count=1 2>/dev/null
    : > hungry.peaked
    sleep 3
  `,
  );
  const settled = hungry.catch(() => undefined);
  try {
    await waitForFile(join(workspace, "hungry.peaked"));
    const idle = await run(lease, "idle", "sleep 1");
    expect(idle.code).toBe(0);
    expect(idle.peakRssKiB).toBeGreaterThan(0);
    expect(idle.peakRssKiB).toBeLessThan(32 * 1024);
    const busy = await hungry;
    expect(busy.code).toBe(0);
    expect(busy.peakRssKiB).toBeGreaterThan(90 * 1024);
  } finally {
    await settled;
  }
}, 60_000);

// Kills: remembering across a unit restart that the unit's cgroup was delegated. The restarted
// unit has a new cgroup, and without a new delegation its leaves have no memory counter.
test("an invocation in a restarted unit still reports its own memory peak", async () => {
  const lease = "memory-peak-restart";
  await startLease(lease, "terminal");
  const before = await run(lease, "before", "sleep 0.2");
  expect(before.code).toBe(0);
  expect(before.peakRssKiB).toBeGreaterThan(0);
  await backend.reap(lease);
  const after = await run(
    lease,
    "after",
    "IFS= read -r group < /proc/self/cgroup && printf '%s' \"$group\"",
  );
  expect(after.code).toBe(0);
  expect(new TextDecoder().decode(after.stdout)).toMatch(/^0::\/invoke-[0-9a-f-]+$/u);
  expect(after.peakRssKiB).toBeGreaterThan(0);
  expect(after.peakRssKiB).toBeLessThan(32 * 1024);
}, 60_000);
