import type { CommandResult } from "@cell/backends";

import { afterAll, beforeAll, expect } from "bun:test";

import { createBackendFixture, limits } from "./backend-fixture.js";

// The option is named, although false is its default, so that this file states the default's
// behaviour whatever a run of the whole suite chooses for the files that leave it unset.
const { backend, cleanup, setup, startLease, test } = await createBackendFixture({
  invocationMemoryPeak: false,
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

/** Prints the cgroup of the invocation and of the unit's init, as the unit sees them. */
const GROUPS = `
  IFS= read -r own < /proc/self/cgroup
  IFS= read -r init < /proc/1/cgroup
  printf '%s %s' "$own" "$init"
`;

// Kills: restructuring a unit's cgroup without the opt-in: its own processes must stay in the
// unit cgroup, where the runtime put them, after a gated invocation and after the next one. The
// memory figure is then the wrapper's, which is never zero for a command that ran.
test("without the option a unit's own processes stay in the unit cgroup", async () => {
  const lease = "memory-default-unit";
  await startLease(lease, "terminal");
  const first = await run(lease, "first", GROUPS);
  const second = await run(lease, "second", GROUPS);
  for (const result of [first, second]) {
    expect(result.code).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toMatch(/^0::\/invoke-[0-9a-f-]+ 0::\/$/u);
    expect(result.peakRssKiB).toBeGreaterThan(0);
  }
}, 60_000);
