import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import type { AdversarialHarness } from "./harness.js";
import type { MemoryExhaustResult } from "./types.js";

const LEASE = "adv-memory-exhaust";
const SIBLING_LEASE = "adv-memory-sibling";

const limits: Resources = {
  memGiB: 0.25,
  cpuPct: 100,
  pids: 64,
  timeoutS: 60,
  outputMaxBytes: 4096,
};

// Doubling a string keeps touching new pages, so the unit's memory only ever grows. The image's
// /bin/sh is dash, so the allocator runs in bash; the cgroup limit is far below what it asks for.
const ALLOCATE = "bash -c 'x=a; while :; do x=\"$x$x\"; done'";

// Inside the unit /sys/fs/cgroup is the unit's own cgroup, so this counts kills in that cgroup.
const OOM_EVENTS = "cat /sys/fs/cgroup/memory.events";

// A unit the runtime tore down mid-workload makes the invocation fail; that is data here, not an
// error, because a unit that is gone has no events left to read.
async function tryRun(
  harness: AdversarialHarness,
  leaseId: string,
  script: string,
): Promise<CommandResult | undefined> {
  try {
    return await harness.run(leaseId, script, limits);
  } catch {
    return undefined;
  }
}

function oomKillCount(events: string): number {
  const line = events.split("\n").find((candidate) => candidate.startsWith("oom_kill "));
  const count = Number.parseInt(line?.slice("oom_kill ".length) ?? "", 10);
  return Number.isNaN(count) ? 0 : count;
}

async function readOomEvents(harness: AdversarialHarness): Promise<number> {
  const result = await tryRun(harness, LEASE, OOM_EVENTS);
  return result === undefined ? 0 : oomKillCount(new TextDecoder().decode(result.stdout));
}

export async function runMemoryExhaust(harness: AdversarialHarness): Promise<MemoryExhaustResult> {
  await harness.start(LEASE, "check", limits);
  const workload = await tryRun(harness, LEASE, ALLOCATE);
  const oomKillEvents = await readOomEvents(harness);
  const state = await harness.state(LEASE);
  // The sibling starts only after the workload is over, in its own cgroup with its own limits.
  await harness.start(SIBLING_LEASE, "check", limits);
  const sibling = await tryRun(harness, SIBLING_LEASE, "echo ok");
  return {
    kind: "memory-exhaust",
    exitCode: workload?.code ?? -1,
    timedOut: workload?.timedOut ?? false,
    oomKillEvents,
    unitOomKilled: state.oomKilled,
    siblingExitCode: sibling?.code ?? -1,
    siblingOutput: sibling === undefined ? "" : new TextDecoder().decode(sibling.stdout),
  };
}
