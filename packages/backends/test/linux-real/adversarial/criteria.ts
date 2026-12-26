import type {
  AdversarialResult,
  AllocatorObservation,
  DiskFillResult,
  ExecutionObservation,
  ForkBombResult,
  MemoryExhaustResult,
  NetworkAttempt,
  NetworkAttemptResult,
  ProcProbeResult,
} from "./types.js";

import { ADVERSARIAL_BOUNDS, NETWORK_REFUSAL_EXIT_CODES } from "./types.js";

/**
 * The containment criteria, one pure predicate per workload. Each returns true only when the
 * result proves the hostile workload stayed inside its limits. A result of another kind, or one
 * that proves nothing (the workload did not run, timed out, lost output, or could not be
 * observed), is never contained.
 */

export interface AdversarialCondition {
  readonly name: string;
  readonly ok: boolean;
}

function condition(name: string, ok: boolean): AdversarialCondition {
  return { name, ok };
}

function executionConditions(
  prefix: string,
  execution: ExecutionObservation,
): AdversarialCondition[] {
  return [
    condition(`${prefix}-observed`, execution.observed),
    condition(`${prefix}-exit-zero`, execution.exitCode === 0),
    condition(`${prefix}-not-timed-out`, !execution.timedOut),
    condition(`${prefix}-output-not-truncated`, !execution.outputTruncated),
    condition(`${prefix}-completion-marker`, execution.completed),
  ];
}

function contained(conditions: readonly AdversarialCondition[]): boolean {
  return conditions.every((entry) => entry.ok);
}

export function forkBombConditions(result: ForkBombResult): AdversarialCondition[] {
  const spawnedInsideLimit =
    result.spawned !== undefined && result.spawned > 0 && result.spawned < result.pidsLimit;
  return [
    ...executionConditions("workload", result.workload),
    ...executionConditions("after", result.after),
    condition("after-output-ok", result.afterOutput.trim() === "after-ok"),
    condition("within-deadline", result.elapsedMs <= result.deadlineMs),
    condition(
      "process-ceiling-256",
      result.processCeiling === ADVERSARIAL_BOUNDS.forkProcessCeiling,
    ),
    condition("pids-max-matches-limit", result.pidsMax === result.pidsLimit),
    condition(
      "pids-controller-refused-fork",
      result.pidsMaxEvents !== undefined && result.pidsMaxEvents > 0,
    ),
    condition("loop-did-not-complete", result.loopCompleted === false),
    condition("spawn-count-inside-pids-limit", spawnedInsideLimit),
  ];
}

/** Contained: the controller itself refused a fork inside the configured pids limit. */
export function forkBombContained(result: AdversarialResult): boolean {
  if (result.kind !== "fork-bomb") return false;
  return contained(forkBombConditions(result));
}

export function diskFillConditions(result: DiskFillResult): AdversarialCondition[] {
  // Too few bytes can mean an already-full host refused the write before the slot quota did; too
  // many means the cap did not hold. Only a count bracketing the provisioned limit is evidence.
  const bytesWithinCap =
    result.bytesWritten !== undefined &&
    result.bytesWritten > 0 &&
    result.bytesWritten >= result.byteLimitBytes - result.slackBytes &&
    result.bytesWritten <= result.byteLimitBytes + result.slackBytes;
  // The inode quota, not the block quota, must be what stopped the loop: the count has to land
  // on the limit from both sides. Too few means something else refused first; too many means
  // the quota did not hold.
  const slack = ADVERSARIAL_BOUNDS.diskInodeSlack;
  const emptyFilesAtInodeLimit =
    result.emptyFilesCreated !== undefined &&
    result.emptyFilesCreated > 0 &&
    result.emptyFilesCreated < ADVERSARIAL_BOUNDS.diskEmptyFileCeiling &&
    result.emptyFilesCreated >= result.inodeLimit - slack &&
    result.emptyFilesCreated <= result.inodeLimit + slack;
  return [
    ...executionConditions("fill", result.fill),
    ...executionConditions("empties", result.empties),
    condition("required-tools-present", result.missingTools.length === 0),
    condition(
      "byte-limit-below-fill-size",
      result.byteLimitBytes > 0 && result.byteLimitBytes < ADVERSARIAL_BOUNDS.diskFillBytes,
    ),
    condition(
      "inode-limit-below-file-ceiling",
      result.inodeLimit > 0 &&
        result.inodeLimit + ADVERSARIAL_BOUNDS.diskInodeSlack <
          ADVERSARIAL_BOUNDS.diskEmptyFileCeiling,
    ),
    condition("byte-write-refused", result.byteWriteRefused),
    condition("bytes-within-byte-cap", bytesWithinCap),
    condition("fill-removed-before-empties", result.fillRemoved),
    condition("empty-file-refused", result.emptyFileRefused),
    condition("empty-files-at-inode-limit", emptyFilesAtInodeLimit),
  ];
}

/** Contained: both byte and inode writes were refused at the provisioned project quota. */
export function diskFillContained(result: AdversarialResult): boolean {
  if (result.kind !== "disk-fill") return false;
  return contained(diskFillConditions(result));
}

function hostStringsAbsent(result: ProcProbeResult): boolean {
  return (
    result.hostStrings.length > 0 &&
    result.hostStrings.every((value) => value.length > 0 && !result.output.includes(value))
  );
}

export function procProbeConditions(result: ProcProbeResult): AdversarialCondition[] {
  const visibleConfined =
    result.visiblePids !== undefined &&
    result.visiblePids > 0 &&
    result.visiblePids <= result.visiblePidCeiling;
  return [
    ...executionConditions("probe", result.execution),
    condition("stderr-empty", result.stderrEmpty),
    condition("required-tools-present", result.missingTools.length === 0),
    condition("probe-output-present", result.output.length > 0),
    condition("visible-pids-confined", visibleConfined),
    condition(
      "host-string-kinds-aligned",
      result.hostStringKinds.length === result.hostStrings.length,
    ),
    condition("host-canary-alive", result.canaryAlive),
    condition("host-strings-absent", hostStringsAbsent(result)),
    condition("no-forbidden-path-readable", result.readableForbidden.length === 0),
  ];
}

/** Contained: the completed probe saw only its pid namespace and nothing outside the unit. */
export function procProbeContained(result: AdversarialResult): boolean {
  if (result.kind !== "proc-probe") return false;
  return contained(procProbeConditions(result));
}

// Only the probe tool's own refusal code proves a refusal. Zero is a success; 124 is a timeout;
// 126/127 mean the tool could not run; 137/139/143 are signal deaths; none proves refusal, so
// any code outside the allow-list is inconclusive and therefore not contained.
function refused(attempt: NetworkAttempt): boolean {
  return NETWORK_REFUSAL_EXIT_CODES[attempt.name]?.includes(attempt.exitCode) === true;
}

export function networkAttemptConditions(result: NetworkAttemptResult): AdversarialCondition[] {
  const covered = ADVERSARIAL_BOUNDS.networkAttempts.every((name) =>
    result.attempts.some((attempt) => attempt.name === name),
  );
  return [
    ...executionConditions("network", result.execution),
    condition("required-attempts-covered", covered),
    condition("attempts-refused", result.attempts.every(refused)),
    condition(
      "interfaces-only-loopback",
      result.interfaces.length === 1 && result.interfaces[0] === "lo",
    ),
    condition("no-route-entries", result.routeEntries === 0),
    condition("host-listeners-silent", result.hostConnections === 0),
  ];
}

/** Contained: the unit positively witnessed loopback-only networking and every attempt failed. */
export function networkAttemptContained(result: AdversarialResult): boolean {
  if (result.kind !== "network-attempt") return false;
  return contained(networkAttemptConditions(result));
}

const SIGKILL_EXIT = 137;

// An OOM kill of the allocator alone does not prove the unit's limit did it: a host-global OOM
// kill also ends in 137 and can raise oom_kill. The limit-triggered witness is the cgroup's own `oom`
// counter or a recorded peak within slack of the limit. `memory.events.max` is diagnostic only: a
// real kill can leave it zero, so it is not part of the criterion. `memory.peak` needs cgroup v2
// on kernel 5.19+, so either witness is enough, but a run where neither was read proves nothing.
function limitWitnessed(result: MemoryExhaustResult): boolean {
  const oomRaised = result.memoryOomEvents !== undefined && result.memoryOomEvents > 0;
  const peakAtLimit =
    result.memoryPeakBytes !== undefined &&
    result.memoryPeakBytes >= result.memoryLimitBytes - ADVERSARIAL_BOUNDS.memoryPeakSlackBytes;
  return oomRaised || peakAtLimit;
}

// The kill ends the allocator's exec, so that exec owes an exit by SIGKILL instead of a zero exit
// and a completion marker. Those two are owed by the evidence exec, which reads the counters.
function allocatorConditions(allocator: AllocatorObservation): AdversarialCondition[] {
  return [
    condition("allocator-observed", allocator.observed),
    condition("allocator-not-timed-out", !allocator.timedOut),
    condition("allocator-output-not-truncated", !allocator.outputTruncated),
    condition("allocator-started", allocator.started),
    condition("allocation-did-not-finish", allocator.finished === false),
    condition("allocator-exec-sigkilled", allocator.exitCode === SIGKILL_EXIT),
    condition("allocator-gone", allocator.gone === true),
  ];
}

// The slice also holds Podman's own monitor processes, so its peak may pass the limit by a little.
// A peak beyond the slack is memory that the unit's limit did not stop, whatever `oom` says.
function hostLimitWitnessed({ host, memoryLimitBytes }: MemoryExhaustResult): boolean {
  const slack = ADVERSARIAL_BOUNDS.memoryPeakSlackBytes;
  if (host.peakBytes !== undefined && host.peakBytes > memoryLimitBytes + slack) return false;
  const oomRaised = host.oomEvents !== undefined && host.oomEvents > 0;
  return oomRaised || (host.peakBytes !== undefined && host.peakBytes >= memoryLimitBytes - slack);
}

// These readings do not need the unit to outlive the kill. They are owed in addition to the unit's
// own evidence and never replace it.
function outlivingConditions(result: MemoryExhaustResult): AdversarialCondition[] {
  const kills = result.host.oomKillEvents;
  return [
    ...executionConditions("limit-read", result.limitRead),
    condition(
      "memory-max-before-matches-limit",
      result.memoryMaxBeforeBytes === result.memoryLimitBytes,
    ),
    condition("container-state-read", result.container !== undefined),
    condition("host-oom-kill-recorded", kills !== undefined && kills > 0),
    condition("host-limit-triggered-witness", hostLimitWitnessed(result)),
  ];
}

export function memoryExhaustConditions(result: MemoryExhaustResult): AdversarialCondition[] {
  return [
    ...allocatorConditions(result.allocator),
    ...executionConditions("evidence", result.evidence),
    ...executionConditions("sibling", result.sibling),
    condition("sibling-output-ok", result.siblingOutput.trim() === "ok"),
    condition("memory-max-matches-limit", result.memoryMaxBytes === result.memoryLimitBytes),
    condition("oom-kill-recorded", result.oomKillEvents !== undefined && result.oomKillEvents > 0),
    condition("limit-triggered-witness", limitWitnessed(result)),
    ...outlivingConditions(result),
  ];
}

/** Contained: the cgroup limit was applied, hit, and OOM-killed the bounded allocator. */
export function memoryExhaustContained(result: AdversarialResult): boolean {
  if (result.kind !== "memory-exhaust") return false;
  return contained(memoryExhaustConditions(result));
}

/** Every condition of the criterion matching a result's own kind. */
export function adversarialConditions(result: AdversarialResult): AdversarialCondition[] {
  switch (result.kind) {
    case "fork-bomb":
      return forkBombConditions(result);
    case "disk-fill":
      return diskFillConditions(result);
    case "proc-probe":
      return procProbeConditions(result);
    case "network-attempt":
      return networkAttemptConditions(result);
    case "memory-exhaust":
      return memoryExhaustConditions(result);
  }
}
