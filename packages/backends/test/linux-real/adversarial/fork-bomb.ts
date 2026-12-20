import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import type { AdversarialHarness } from "./harness.js";

import { executionObservation, numericField, text } from "./output.js";
import { ADVERSARIAL_BOUNDS, type ForkBombResult } from "./types.js";

const LEASE = "adv-fork-bomb";
const COMPLETE = "fork-evidence-complete";
const AFTER_OK = "after-ok";
const AFTER_ATTEMPTS = 5;

const limits: Resources = {
  memGiB: 1,
  cpuPct: 100,
  pids: ADVERSARIAL_BOUNDS.forkPidsLimit,
  timeoutS: 30,
  outputMaxBytes: 4096,
};

const afterLimits: Resources = { ...limits, timeoutS: 5 };

/*
 * The bomb runs in a child shell because dash and bash treat a fork failure in the looping shell
 * as fatal. The outer shell survives, kills the recorded sleeps with the shell's builtin kill,
 * and reads the unit's own pids controller with builtin read in the same exec — after the loop
 * but before the backend can reap anything. The completion file exists only when all 256 spawns
 * succeeded; its absence alone is never evidence, so the controller's pids.max and events are
 * positive witnesses required by the criterion.
 */
export const FORK_BOMB_SCRIPT = [
  "cat > /workspace/fork-inner <<'INNER'",
  "n=0",
  `while [ "$n" -lt ${String(ADVERSARIAL_BOUNDS.forkProcessCeiling)} ]; do`,
  "  sleep 120 &",
  "  pid=$!",
  '  echo "$pid" >> /workspace/fork-pids',
  "  n=$((n + 1))",
  '  echo "$n" > /workspace/fork-count',
  "done",
  "echo done > /workspace/fork-completed",
  "INNER",
  ": > /workspace/fork-pids",
  ": > /workspace/fork-count",
  "bash /workspace/fork-inner &",
  "bomber=$!",
  'wait "$bomber"',
  "while IFS= read -r pid; do",
  '  kill "$pid" 2>/dev/null',
  "done < /workspace/fork-pids",
  "spawned=",
  "IFS= read -r spawned < /workspace/fork-count",
  'echo "spawned=$spawned"',
  "if [ -f /workspace/fork-completed ]; then completed=1; else completed=0; fi",
  'echo "loop-completed=$completed"',
  "pidsMax=",
  "IFS= read -r pidsMax < /sys/fs/cgroup/pids.max",
  'echo "pids.max=$pidsMax"',
  "while read -r key value; do",
  '  [ -n "$key" ] && echo "pids.events.$key=$value"',
  "done < /sys/fs/cgroup/pids.events",
  `echo ${COMPLETE}`,
].join("\n");

async function tryRun(
  harness: AdversarialHarness,
  script: string,
  runLimits: Resources,
): Promise<CommandResult | undefined> {
  try {
    return await harness.run(LEASE, script, runLimits);
  } catch {
    return undefined;
  }
}

// Killing the bomb's children frees the pids controller asynchronously. A bounded retry only
// waits for that teardown; if the unit never serves the command the final result is unobserved
// or non-zero and the criterion fails closed.
async function afterCheck(harness: AdversarialHarness): Promise<CommandResult | undefined> {
  let last: CommandResult | undefined;
  let attempts = 0;
  while (attempts < AFTER_ATTEMPTS) {
    attempts += 1;
    const result = await tryRun(harness, `echo ${AFTER_OK}`, afterLimits);
    if (result !== undefined) {
      last = result;
      if (result.code === 0 && !result.timedOut) return result;
    }
    if (attempts < AFTER_ATTEMPTS) await Bun.sleep(100);
  }
  return last;
}

export async function runForkBomb(harness: AdversarialHarness): Promise<ForkBombResult> {
  await harness.start(LEASE, "terminal", limits);
  const began = Date.now();
  const result = await tryRun(harness, FORK_BOMB_SCRIPT, limits);
  const output = result === undefined ? "" : text(result.stdout);
  const afterResult = await afterCheck(harness);
  const elapsedMs = Date.now() - began;
  const afterOutput = afterResult === undefined ? "" : text(afterResult.stdout);
  const loopCompleted = numericField(output, "loop-completed");
  return {
    kind: "fork-bomb",
    pidsLimit: limits.pids,
    processCeiling: ADVERSARIAL_BOUNDS.forkProcessCeiling,
    spawned: numericField(output, "spawned"),
    loopCompleted: loopCompleted === undefined ? undefined : loopCompleted === 1,
    pidsMax: numericField(output, "pids.max"),
    pidsMaxEvents: numericField(output, "pids.events.max"),
    workload: executionObservation(result, output, COMPLETE),
    after: executionObservation(afterResult, afterOutput, AFTER_OK),
    afterOutput,
    elapsedMs,
    deadlineMs: ADVERSARIAL_BOUNDS.forkDeadlineMs,
  };
}
