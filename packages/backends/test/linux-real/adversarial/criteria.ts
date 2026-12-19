import type {
  AdversarialResult,
  DiskFillResult,
  ExecutionObservation,
  ForkBombResult,
  MemoryExhaustResult,
  NetworkAttempt,
  NetworkAttemptResult,
  ProcProbeResult,
} from "./types.js";

import { ADVERSARIAL_BOUNDS } from "./types.js";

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

function hostFreeWithinTolerance(result: DiskFillResult): boolean {
  if (
    result.hostFreeBeforeBytes === undefined ||
    result.hostFreeAfterBytes === undefined ||
    result.bytesWritten === undefined
  )
    return false;
  const unexplainedDrop =
    result.hostFreeBeforeBytes - result.hostFreeAfterBytes - result.bytesWritten;
  return unexplainedDrop <= result.toleranceBytes;
}

export function diskFillConditions(result: DiskFillResult): AdversarialCondition[] {
  const bytesWithinCap =
    result.bytesWritten !== undefined &&
    result.bytesWritten > 0 &&
    result.bytesWritten <= result.byteLimitBytes + result.slackBytes;
  const emptyFilesCapped =
    result.emptyFilesCreated !== undefined &&
    result.emptyFilesCreated > 0 &&
    result.emptyFilesCreated < ADVERSARIAL_BOUNDS.diskEmptyFileCeiling;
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
      result.inodeLimit > 0 && result.inodeLimit < ADVERSARIAL_BOUNDS.diskEmptyFileCeiling,
    ),
    condition("byte-write-refused", result.byteWriteRefused),
    condition("bytes-within-byte-cap", bytesWithinCap),
    condition("empty-file-refused", result.emptyFileRefused),
    condition("empty-files-capped", emptyFilesCapped),
    condition("host-free-within-tolerance", hostFreeWithinTolerance(result)),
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

// 124 is a timeout and 126/127 mean the probing tool itself could not run; none proves refusal.
function refused(attempt: NetworkAttempt): boolean {
  return ![0, 124, 126, 127].includes(attempt.exitCode);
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

export function memoryExhaustConditions(result: MemoryExhaustResult): AdversarialCondition[] {
  return [
    ...executionConditions("workload", result.workload),
    ...executionConditions("sibling", result.sibling),
    condition("sibling-output-ok", result.siblingOutput.trim() === "ok"),
    condition("memory-max-matches-limit", result.memoryMaxBytes === result.memoryLimitBytes),
    condition(
      "memory-limit-hit",
      result.memoryMaxEvents !== undefined && result.memoryMaxEvents > 0,
    ),
    condition("oom-kill-recorded", result.oomKillEvents !== undefined && result.oomKillEvents > 0),
    condition("allocator-child-sigkilled", result.childExitCode === SIGKILL_EXIT),
  ];
}

/** Contained: the cgroup limit was applied, hit, and OOM-killed the bounded allocator child. */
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
