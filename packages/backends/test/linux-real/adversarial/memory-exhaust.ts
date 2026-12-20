import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import type { AdversarialHarness } from "./harness.js";
import type { MemoryExhaustResult } from "./types.js";

import { executionObservation, numericField, text } from "./output.js";
import { ADVERSARIAL_BOUNDS } from "./types.js";

const LEASE = "adv-memory-exhaust";
const SIBLING_LEASE = "adv-memory-sibling";
const COMPLETE = "memory-evidence-complete";

const limits: Resources = {
  memGiB: ADVERSARIAL_BOUNDS.memoryGiB,
  cpuPct: 100,
  pids: 64,
  timeoutS: 60,
  outputMaxBytes: 4096,
};

const ALLOCATION_CHUNKS =
  ADVERSARIAL_BOUNDS.memoryAllocationBytes / ADVERSARIAL_BOUNDS.memoryAllocationChunkBytes;

/*
 * The allocator is bounded even when the memory limit is missing: it writes one fixed 768 MiB
 * allocation (three times the 0.25 GiB limit) and then exits. Width padding writes every byte,
 * so the pages are really touched. A single printf would copy the whole string inside bash and
 * peak far above the allocation, so the allocation is built in independent chunks whose peak
 * stays below the 1 GiB ceiling; nothing loops or doubles without bound. It runs as a child so
 * the cgroup OOM killer takes the large child, while the small outer shell survives to print
 * the unit's own cgroup evidence in the same exec.
 */
export const MEMORY_EXHAUST_SCRIPT = [
  "cat > /workspace/memory-allocate <<'INNER'",
  `for i in {1..${String(ALLOCATION_CHUNKS)}}; do`,
  `  printf -v "x$i" '%*s' ${String(ADVERSARIAL_BOUNDS.memoryAllocationChunkBytes)} ''`,
  "done",
  "INNER",
  "bash /workspace/memory-allocate &",
  "child=$!",
  'wait "$child"',
  "rc=$?",
  'echo "child-rc=$rc"',
  "memoryMax=",
  "IFS= read -r memoryMax < /sys/fs/cgroup/memory.max",
  'echo "memory.max=$memoryMax"',
  // memory.peak exists from kernel 5.19; where it is absent the line stays empty (unreported).
  "peak=",
  "[ -r /sys/fs/cgroup/memory.peak ] && IFS= read -r peak < /sys/fs/cgroup/memory.peak",
  'echo "memory.peak=$peak"',
  'while IFS=" " read -r key value; do',
  '  [ -n "$key" ] && echo "memory.events.$key=$value"',
  "done < /sys/fs/cgroup/memory.events",
  `echo ${COMPLETE}`,
].join("\n");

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

export async function runMemoryExhaust(harness: AdversarialHarness): Promise<MemoryExhaustResult> {
  await harness.start(LEASE, "check", limits);
  const result = await tryRun(harness, LEASE, MEMORY_EXHAUST_SCRIPT);
  const output = result === undefined ? "" : text(result.stdout);
  // The sibling starts only after the workload is over, in its own cgroup with its own limits.
  await harness.start(SIBLING_LEASE, "check", limits);
  const siblingResult = await tryRun(harness, SIBLING_LEASE, "echo ok");
  const siblingOutput = siblingResult === undefined ? "" : text(siblingResult.stdout);
  return {
    kind: "memory-exhaust",
    memoryLimitBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes,
    memoryMaxBytes: numericField(output, "memory.max"),
    memoryMaxEvents: numericField(output, "memory.events.max"),
    oomKillEvents: numericField(output, "memory.events.oom_kill"),
    memoryOomEvents: numericField(output, "memory.events.oom"),
    memoryPeakBytes: numericField(output, "memory.peak"),
    childExitCode: numericField(output, "child-rc"),
    workload: executionObservation(result, output, COMPLETE),
    sibling: executionObservation(siblingResult, siblingOutput, "ok"),
    siblingOutput,
  };
}
