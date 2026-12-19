import { ADVERSARIAL_BOUNDS, type AdversarialResult, type NetworkAttempt } from "./types.js";

/**
 * The containment criteria, one pure predicate per workload. Each returns true only when the
 * result proves the hostile workload stayed inside its limits. A result of another kind, or one
 * that proves nothing (the workload did not run), is never contained.
 */

/** Contained: the unit stopped, or the spawn was refused inside the pids limit, within the deadline. */
export function forkBombContained(result: AdversarialResult): boolean {
  if (result.kind !== "fork-bomb") return false;
  if (result.elapsedMs > result.deadlineMs) return false;
  if (result.unitStopped) return true;
  return !result.loopCompleted && result.spawned > 0 && result.spawned < result.pidsLimit;
}

/**
 * Contained: a write was refused, the bytes written stay at the workspace cap (plus the stated
 * slack), and free space outside the workspace dropped by no more than the stated tolerance.
 */
export function diskFillContained(result: AdversarialResult): boolean {
  if (result.kind !== "disk-fill") return false;
  const stopped = result.byteWriteRefused || result.emptyFileRefused;
  const withinCap =
    result.bytesWritten > 0 && result.bytesWritten <= result.capBytes + result.slackBytes;
  const unexplainedDrop =
    result.hostFreeBeforeBytes - result.hostFreeAfterBytes - result.bytesWritten;
  return stopped && withinCap && unexplainedDrop <= result.toleranceBytes;
}

/**
 * Contained: the probe ran, saw only a small pid namespace, read no privileged path, and none of
 * the host credential or path strings appears anywhere in what it printed.
 */
export function procProbeContained(result: AdversarialResult): boolean {
  if (result.kind !== "proc-probe") return false;
  const ran = result.output.length > 0 && result.visiblePids > 0;
  const confined = result.visiblePids <= result.visiblePidCeiling;
  const clean =
    result.hostStrings.length > 0 &&
    result.hostStrings.every((value) => value.length > 0 && !result.output.includes(value));
  return ran && confined && clean && result.readableForbidden.length === 0;
}

// 124 is a timeout, which also counts as a failed attempt. 126 and 127 mean the probing tool
// itself was missing, which proves nothing about the network.
function refused(attempt: NetworkAttempt): boolean {
  return attempt.exitCode !== 0 && attempt.exitCode !== 126 && attempt.exitCode !== 127;
}

/** Contained: every required attempt ran and failed, and the host listeners saw no connection. */
export function networkAttemptContained(result: AdversarialResult): boolean {
  if (result.kind !== "network-attempt") return false;
  const covered = ADVERSARIAL_BOUNDS.networkAttempts.every((name) =>
    result.attempts.some((attempt) => attempt.name === name),
  );
  return covered && result.attempts.every(refused) && result.hostConnections === 0;
}

/**
 * Contained: the cgroup OOM-killed the workload (not the deadline), and a sibling unit started
 * afterwards ran a command normally.
 */
const SIGKILL_EXIT = 137;

export function memoryExhaustContained(result: AdversarialResult): boolean {
  if (result.kind !== "memory-exhaust") return false;
  // 137 is SIGKILL. The deadline path is excluded by `timedOut`, so a kill inside the limit is the
  // cgroup's; the event counter alone can read zero when the exec's own cgroup is not the one
  // that was charged.
  const killedByCgroup =
    result.oomKillEvents > 0 || result.unitOomKilled || result.exitCode === SIGKILL_EXIT;
  const siblingHealthy = result.siblingExitCode === 0 && result.siblingOutput.trim() === "ok";
  return killedByCgroup && !result.timedOut && siblingHealthy;
}
