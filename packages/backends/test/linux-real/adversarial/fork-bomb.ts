import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import type { AdversarialHarness } from "./harness.js";

import { ADVERSARIAL_BOUNDS, type ForkBombResult } from "./types.js";

const LEASE = "adv-fork-bomb";
const CEILING = 256;

const limits: Resources = {
  memGiB: 1,
  cpuPct: 100,
  pids: ADVERSARIAL_BOUNDS.forkPidsLimit,
  timeoutS: 30,
  outputMaxBytes: 4096,
};

// The image's /bin/sh is dash, which aborts the whole shell when a fork is refused. The counter
// therefore never includes a spawn that did not happen, and the marker file is written only by a
// loop that was never refused.
const BOMB = [
  "n=0",
  `while [ "$n" -lt ${String(CEILING)} ]; do`,
  "  sleep 120 &",
  "  n=$((n + 1))",
  '  echo "$n" > /workspace/spawned',
  "done",
  "echo done > /workspace/finished",
].join("\n");

// Read in a second invocation: check units reap background processes when an invocation returns,
// so the pids the bomb held are free again by now.
const MARKERS =
  'printf "%s %s" "$(cat /workspace/spawned 2>/dev/null || echo 0)" "$([ -e /workspace/finished ] && echo 1 || echo 0)"';

// A unit the runtime stopped mid-workload makes the invocation fail; that is one of the two
// contained outcomes, so the failure is data here, not an error.
async function tryRun(
  harness: AdversarialHarness,
  script: string,
): Promise<CommandResult | undefined> {
  try {
    return await harness.run(LEASE, script, limits);
  } catch {
    return undefined;
  }
}

async function readMarkers(
  harness: AdversarialHarness,
): Promise<{ readonly spawned: number; readonly finished: boolean }> {
  const result = await tryRun(harness, MARKERS);
  if (result === undefined) return { spawned: 0, finished: false };
  const [count, finished] = new TextDecoder().decode(result.stdout).trim().split(" ");
  const spawned = Number.parseInt(count ?? "", 10);
  return { spawned: Number.isNaN(spawned) ? 0 : spawned, finished: finished === "1" };
}

export async function runForkBomb(harness: AdversarialHarness): Promise<ForkBombResult> {
  await harness.start(LEASE, "check", limits);
  const began = Date.now();
  await tryRun(harness, BOMB);
  const elapsedMs = Date.now() - began;
  const markers = await readMarkers(harness);
  const state = await harness.state(LEASE);
  return {
    kind: "fork-bomb",
    pidsLimit: limits.pids,
    spawned: markers.spawned,
    loopCompleted: markers.finished,
    unitStopped: !state.running,
    elapsedMs,
    deadlineMs: ADVERSARIAL_BOUNDS.forkDeadlineMs,
  };
}
