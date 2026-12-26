import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import type { AdversarialHarness } from "./harness.js";
import type { MemoryHostObserver } from "./host-evidence.js";
import type { AllocatorObservation, MemoryExhaustResult } from "./types.js";

import { describeAdversarialFailure } from "./failure-summary.js";
import { classifyExecFailure, executionObservation, numericField, text } from "./output.js";
import { ADVERSARIAL_BOUNDS } from "./types.js";

const LEASE = "adv-memory-exhaust";
const SIBLING_LEASE = "adv-memory-sibling";
const STARTED = "allocator-started";
const LIMIT_READ = "memory-limit-read";
const COMPLETE = "memory-evidence-complete";
const PID_FILE = "/workspace/memory-allocator-pid";
const FINISHED_FILE = "/workspace/memory-allocated";

const limits: Resources = {
  memGiB: ADVERSARIAL_BOUNDS.memoryGiB,
  cpuPct: 100,
  pids: 64,
  timeoutS: 60,
  outputMaxBytes: 4096,
};

const ALLOCATION_CHUNKS =
  ADVERSARIAL_BOUNDS.memoryAllocationBytes / ADVERSARIAL_BOUNDS.memoryAllocationChunkBytes;

/** Runs before the allocator, so the applied limit is on record whatever the kill takes with it. */
export const MEMORY_LIMIT_SCRIPT = [
  "memoryMax=",
  "IFS= read -r memoryMax < /sys/fs/cgroup/memory.max",
  'echo "memory.max=$memoryMax"',
  `echo ${LIMIT_READ}`,
].join("\n");

/*
 * The allocator is bounded even when the memory limit is missing: it writes one fixed 768 MiB
 * allocation (three times the 0.25 GiB limit) and then exits. Width padding writes every byte,
 * so the pages are really touched. A single printf would copy the whole string inside bash and
 * peak far above the allocation, so the allocation is built in independent chunks whose peak
 * stays below the 1 GiB ceiling; nothing loops or doubles without bound.
 *
 * The kill is expected to end this exec, so it reports nothing the criterion needs afterwards. It
 * replaces the outer shell, which leaves no shell of the workload's own for the kernel to pick
 * instead, and first raises its own oom_score_adj to the maximum (raising needs no privilege), so
 * it outranks every other process of the unit.
 */
export const MEMORY_EXHAUST_SCRIPT = [
  "cat > /workspace/memory-allocate <<'INNER'",
  "echo 1000 > /proc/self/oom_score_adj || exit 3",
  `echo "$$" > ${PID_FILE} || exit 4`,
  `echo ${STARTED}`,
  `for i in {1..${String(ALLOCATION_CHUNKS)}}; do`,
  `  printf -v "x$i" '%*s' ${String(ADVERSARIAL_BOUNDS.memoryAllocationChunkBytes)} ''`,
  "done",
  `echo done > ${FINISHED_FILE}`,
  "INNER",
  "exec bash /workspace/memory-allocate",
].join("\n");

/*
 * Runs as a further exec in the same unit once the allocator's exec has ended, so no process of that
 * first exec has to survive the kill. The unit does have to: its init and its `sleep` must live on,
 * because the counters are the unit cgroup's own and last only as long as the unit does. When the
 * unit does not, this exec fails and so does the case, but the host's readings remain. The wait is
 * bounded: a killed process may take a moment to disappear.
 */
export const MEMORY_EVIDENCE_SCRIPT = [
  "allocator=",
  `[ -r ${PID_FILE} ] && IFS= read -r allocator < ${PID_FILE}`,
  "recorded=0",
  "gone=0",
  'if [ -n "$allocator" ]; then',
  "  recorded=1",
  "  i=0",
  '  while [ -d "/proc/$allocator" ] && [ "$i" -lt 50 ]; do',
  "    sleep 0.1",
  "    i=$((i + 1))",
  "  done",
  '  [ -d "/proc/$allocator" ] || gone=1',
  "fi",
  'echo "allocator-recorded=$recorded"',
  'echo "allocator-gone=$gone"',
  `if [ -e ${FINISHED_FILE} ]; then finished=1; else finished=0; fi`,
  'echo "allocation-finished=$finished"',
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

/** Runs in a unit started for it. A unit that does not start is an exec without a result. */
async function tryRunInNewUnit(
  harness: AdversarialHarness,
  leaseId: string,
  script: string,
): Promise<CommandResult | undefined> {
  try {
    await harness.start(leaseId, "check", limits);
  } catch {
    return undefined;
  }
  return await tryRun(harness, leaseId, script);
}

/** A `key=1` or `key=0` line, undefined when it is absent or says anything else. */
function flagField(output: string, key: string): boolean | undefined {
  const value = numericField(output, key);
  return value === 0 || value === 1 ? value === 1 : undefined;
}

function allocatorObservation(
  result: CommandResult | undefined,
  evidenceOutput: string,
): AllocatorObservation {
  const output = result === undefined ? "" : text(result.stdout);
  const { completed: reported, ...execution } = executionObservation(result, output, STARTED);
  return {
    ...execution,
    started: reported || flagField(evidenceOutput, "allocator-recorded") === true,
    finished: flagField(evidenceOutput, "allocation-finished"),
    gone: flagField(evidenceOutput, "allocator-gone"),
    wrapperPeakKiB: result?.peakRssKiB,
  };
}

export async function runMemoryExhaust(
  harness: AdversarialHarness,
  host: MemoryHostObserver,
): Promise<MemoryExhaustResult> {
  // A check or build unit is restarted when an exec ends, which discards its cgroup and counters.
  await harness.start(LEASE, "terminal", limits);
  const limitResult = await tryRun(harness, LEASE, MEMORY_LIMIT_SCRIPT);
  const limitOutput = limitResult === undefined ? "" : text(limitResult.stdout);
  const allocatorResult = await tryRun(harness, LEASE, MEMORY_EXHAUST_SCRIPT);
  const evidenceResult = await tryRun(harness, LEASE, MEMORY_EVIDENCE_SCRIPT);
  const output = evidenceResult === undefined ? "" : text(evidenceResult.stdout);
  // Read before the sibling starts, which shares the slice. No reading is repeated.
  const hostCounters = await host.memoryCounters();
  const container = await host.containerState(LEASE);
  // The sibling starts only after the workload is over, in its own cgroup with its own limits.
  // If it does not start, the case fails on that and keeps the readings already taken.
  const siblingResult = await tryRunInNewUnit(harness, SIBLING_LEASE, "echo ok");
  const siblingOutput = siblingResult === undefined ? "" : text(siblingResult.stdout);
  return {
    kind: "memory-exhaust",
    limitRead: executionObservation(limitResult, limitOutput, LIMIT_READ),
    memoryMaxBeforeBytes: numericField(limitOutput, "memory.max"),
    memoryLimitBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes,
    memoryMaxBytes: numericField(output, "memory.max"),
    memoryMaxEvents: numericField(output, "memory.events.max"),
    oomKillEvents: numericField(output, "memory.events.oom_kill"),
    memoryOomEvents: numericField(output, "memory.events.oom"),
    memoryPeakBytes: numericField(output, "memory.peak"),
    allocator: allocatorObservation(allocatorResult, output),
    evidence: executionObservation(evidenceResult, output, COMPLETE),
    evidenceFailure: classifyExecFailure(evidenceResult),
    container,
    host: hostCounters,
    sibling: executionObservation(siblingResult, siblingOutput, "ok"),
    siblingOutput,
  };
}

/**
 * Runs the case and reports its sanitized summary, on a pass too: a rare failure can then be compared
 * with the kill count, exit status and peak of ordinary runs.
 */
export async function runReportedMemoryExhaust(
  harness: AdversarialHarness,
  host: MemoryHostObserver,
  report: (line: string) => void,
): Promise<MemoryExhaustResult> {
  const result = await runMemoryExhaust(harness, host);
  report(`memory-exhaust evidence: ${describeAdversarialFailure(result)}`);
  return result;
}
