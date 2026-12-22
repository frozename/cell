import type { CommandResult } from "@cell/backends";

import { afterAll, beforeAll, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createBackendFixture, limits, workspaceRoot } from "./backend-fixture.js";

const { backend, cleanup, setup, startLease, test } = await createBackendFixture();

beforeAll(setup, 60_000);
afterAll(cleanup, 120_000);

function run(
  leaseId: string,
  execId: string,
  script: string,
  signal = new AbortController().signal,
): Promise<CommandResult> {
  return backend.execUnit({
    leaseId,
    execId,
    argv: ["/bin/sh", "-c", script],
    cwd: ".",
    env: { CI: "invocation-test" },
    stdin: null,
    limits: { ...limits, timeoutS: 25 },
    signal,
  });
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() >= deadline) throw new Error(`workload did not create ${path}`);
    await Bun.sleep(20);
  }
}

// Kills: targeted stop leaves a detached, environment-cleared descendant alive, or kills other work.
test("targeted stop removes only its detached survivor", async () => {
  const lease = "boundary-targeted";
  const workspace = join(workspaceRoot, lease);
  await startLease(lease, "terminal");
  expect(
    (await run(lease, "prior", "sleep 60 </dev/null >/dev/null 2>&1 & echo $! > prior.pid")).code,
  ).toBe(0);
  const target = run(
    lease,
    "target",
    `
    # The subshell exits at once, so the detached process is reparented out of this tree.
    ( env -i PATH=/usr/bin:/bin setsid /bin/sh -c 'test -z "\${CI+x}" || exit 1; echo $$ > detached.pid; exec sleep 60' </dev/null >/dev/null 2>&1 & )
    sleep 60
  `,
  );
  const sibling = run(
    lease,
    "sibling",
    `
    printf "%s\\n" "$$" > sibling.pid
    while [ ! -f sibling.finish ]; do sleep 0.05; done
    printf sibling-finished
  `,
  );
  const settled = Promise.allSettled([target, sibling]);
  try {
    await Promise.all([
      waitForFile(join(workspace, "detached.pid")),
      waitForFile(join(workspace, "sibling.pid")),
    ]);
    expect(
      (await run(lease, "before", 'kill -0 "$(cat detached.pid)" && kill -0 "$(cat prior.pid)"'))
        .code,
    ).toBe(0);
    expect(await backend.stopInvocation(lease, "target")).toBe("proven");
    expect((await target).timedOut).toBe(false);
    const proof = await run(
      lease,
      "after",
      `
      set -e
      read -r detached < detached.pid
      if kill -0 "$detached" 2>/dev/null; then exit 1; fi
      kill -0 "$(cat prior.pid)"
      kill -0 "$(cat sibling.pid)"
    `,
    );
    expect(proof.code).toBe(0);
  } finally {
    // The unit user owns the workspace, so the host cannot create this file directly.
    await run(lease, "finish", ": > sibling.finish");
    await settled;
  }
  const result = await sibling;
  expect(result.code).toBe(0);
  expect(new TextDecoder().decode(result.stdout)).toBe("sibling-finished");
}, 60_000);

// Kills: cancellation during launch still lets the command cross the gate and leave a workload.
test("immediate abort leaves no workload", async () => {
  const lease = "boundary-immediate-abort";
  await startLease(lease, "scratch");
  const abort = new AbortController();
  const result = run(lease, "aborted", "echo $$ > aborted.pid; exec sleep 60", abort.signal).catch(
    String,
  );
  abort.abort();
  expect(await result).toContain("invocation cancelled before launch");
  expect((await run(lease, "next", "test ! -e aborted.pid")).code).toBe(0);
}, 60_000);

// Kills: the burst running without invocation cgroups or sharing a leaf between invocations.
test("32 simultaneous invocations run in distinct leaves across four units", async () => {
  const units = Array.from({ length: 4 }, (_, index) => `boundary-burst-${String(index)}`);
  for (const lease of units) await startLease(lease, "terminal");
  const results = await Promise.allSettled(
    units.flatMap((lease) =>
      Array.from({ length: 8 }, (_, index) =>
        run(
          lease,
          `${lease}-${String(index)}`,
          `IFS= read -r cg < /proc/self/cgroup && printf '%s' "$cg"`,
        ),
      ),
    ),
  );
  const groups = results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    expect(result.value.code).toBe(0);
    expect(result.value.timedOut).toBe(false);
    const group = new TextDecoder().decode(result.value.stdout);
    expect(group).toMatch(/^0::\/invoke-[0-9a-f-]+$/u);
    return group;
  });
  expect(new Set(groups).size).toBe(32);
}, 90_000);

// Kills: successful completion reaps prior background work, or release leaves it alive.
test("normal completion preserves background work until release", async () => {
  const lease = "boundary-background";
  const heartbeat = join(workspaceRoot, lease, "heartbeat");
  await startLease(lease, "terminal");
  expect(
    (
      await run(
        lease,
        "background",
        `
    /bin/sh -c 'while :; do printf x >> heartbeat; sleep 0.05; done' </dev/null >/dev/null 2>&1 &
  `,
      )
    ).code,
  ).toBe(0);
  await waitForFile(heartbeat);
  const before = await readFile(heartbeat, "utf8");
  expect((await run(lease, "foreground", "sleep 0.2")).code).toBe(0);
  expect((await readFile(heartbeat, "utf8")).length).toBeGreaterThan(before.length);
  await backend.releaseUnit(lease);
  const released = await readFile(heartbeat, "utf8");
  await Bun.sleep(300);
  expect(await readFile(heartbeat, "utf8")).toBe(released);
}, 60_000);
