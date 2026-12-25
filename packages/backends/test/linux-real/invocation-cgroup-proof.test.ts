import type { CommandResult } from "@cell/backends";

import { afterAll, beforeAll, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createBackendFixture, limits, workspaceRoot } from "./backend-fixture.js";

const { backend, cleanup, setup, startLease, test } = await createBackendFixture();

beforeAll(setup, 60_000);
afterAll(cleanup, 120_000);

function run(leaseId: string, execId: string, script: string): Promise<CommandResult> {
  return backend.execUnit({
    leaseId,
    execId,
    argv: ["/bin/sh", "-c", script],
    cwd: ".",
    env: { CI: "invocation-proof" },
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

/**
 * Shows, from inside the unit, everything a marker matcher could use to find the survivor: its
 * environment, its argv and its session. It prints the survivor's cgroup.
 */
const WITNESS = `
  set -e
  read -r survivor < survivor.pid
  kill -0 "$survivor"
  # A process the payload did not scrub still carries the marker, so the matcher has a signal.
  # The shell names itself by PID: it opens a redirection in the child it forks for tr, and once
  # that child has become tr the kernel returns nothing from the /proc/self/environ it opened.
  tr '\\0' '\\n' < "/proc/$$/environ" | grep -q '^SANDBOX_INVOCATION=' || exit 10
  # Each file is read before it is searched: a read that fails or returns nothing must fail the
  # witness, not pass it as "marker absent".
  environ=$(tr '\\0' '\\n' < "/proc/$survivor/environ")
  [ -n "$environ" ] || exit 14
  cmdline=$(tr '\\0' '\\n' < "/proc/$survivor/cmdline")
  [ -n "$cmdline" ] || exit 15
  if printf '%s\\n' "$environ" | grep -q '^SANDBOX_INVOCATION='; then exit 11; fi
  if printf '%s\\n' "$cmdline" | grep -q 'cell-'; then exit 12; fi
  set -- $(sed 's/.*) //' "/proc/$survivor/stat")
  [ "$4" = "$survivor" ] || exit 13
  IFS= read -r group < "/proc/$survivor/cgroup"
  printf '%s' "$group"
`;

// Kills: proving a stop by matching the invocation marker in each process's environment or argv
// (which this survivor scrubbed) instead of killing the invocation cgroup and seeing it empty.
test("a double-forked, setsid, env- and argv-scrubbed survivor is killed by a proven stop", async () => {
  const lease = "proof-scrubbed-survivor";
  const workspace = join(workspaceRoot, lease);
  await startLease(lease, "terminal");
  const target = run(
    lease,
    "target",
    `
    IFS= read -r group < /proc/self/cgroup && printf '%s' "$group" > target.cgroup
    # The inner subshell exits at once, so the survivor is reparented out of this tree; it then
    # leads a new session with an empty environment and an argv that names only sleep.
    ( ( env -i PATH=/usr/bin:/bin setsid /bin/sh -c 'echo $$ > survivor.pid; exec sleep 60' </dev/null >/dev/null 2>&1 & ) & )
    sleep 60
  `,
  );
  const settled = target.catch(() => undefined);
  try {
    await Promise.all([
      waitForFile(join(workspace, "survivor.pid")),
      waitForFile(join(workspace, "target.cgroup")),
    ]);
    const witness = await run(lease, "witness", WITNESS);
    expect(witness.code).toBe(0);
    const targetGroup = await readFile(join(workspace, "target.cgroup"), "utf8");
    expect(targetGroup).toMatch(/^0::\/invoke-[0-9a-f-]+$/u);
    expect(new TextDecoder().decode(witness.stdout)).toBe(targetGroup);
    expect(await backend.stopInvocation(lease, "target")).toBe("proven");
    const after = await run(
      lease,
      "after",
      'read -r survivor < survivor.pid; if kill -0 "$survivor" 2>/dev/null; then exit 1; fi',
    );
    expect(after.code).toBe(0);
  } finally {
    await settled;
  }
}, 60_000);

// Kills: measuring an invocation's CPU as the unit-wide delta around it, which charges a
// concurrent invocation's CPU to an idle one, instead of reading its own invocation cgroup.
test("an idle invocation is not charged the CPU of a concurrent one", async () => {
  const lease = "proof-cpu-attribution";
  const workspace = join(workspaceRoot, lease);
  await startLease(lease, "terminal");
  const burner = run(
    lease,
    "burner",
    `
    : > burner.started
    end=$(( $(date +%s) + 4 ))
    while [ "$(date +%s)" -lt "$end" ]; do :; done
  `,
  );
  const settled = burner.catch(() => undefined);
  try {
    await waitForFile(join(workspace, "burner.started"));
    const idle = await run(lease, "idle", "sleep 2");
    expect(idle.code).toBe(0);
    expect(idle.cpuS).toBeLessThan(0.3);
    const busy = await burner;
    expect(busy.code).toBe(0);
    expect(busy.cpuS).toBeGreaterThan(1);
  } finally {
    await settled;
  }
}, 60_000);

// Kills: reporting the unit-wide memory peak as an invocation's own, which charges a concurrent
// invocation's memory to an idle one, instead of reading its own invocation cgroup.
test("an idle invocation is not charged the memory peak of a concurrent one", async () => {
  const lease = "proof-memory-attribution";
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
  const lease = "proof-memory-restart";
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
