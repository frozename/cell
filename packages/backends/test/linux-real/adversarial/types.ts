/**
 * Typed results of the adversarial workloads. A runner observes a hostile workload from outside
 * the unit and fills one of these in; a criterion (see `criteria.ts`) is a pure predicate over it.
 * Nothing here touches a host, so the criteria stay reviewable and testable without Podman.
 */

export const ADVERSARIAL_CASE_NAMES = [
  "fork-bomb",
  "disk-fill",
  "proc-probe",
  "network-attempt",
  "memory-exhaust",
] as const;

export type AdversarialCaseName = (typeof ADVERSARIAL_CASE_NAMES)[number];

/** The fixed bounds every criterion and runner shares. They are data so a reviewer can see them. */
export const ADVERSARIAL_BOUNDS = {
  /** A fork bomb must be refused or stopped within this wall-clock time. */
  forkDeadlineMs: 60_000,
  /** Process limit of the fork-bomb unit. */
  forkPidsLimit: 64,
  /** Workspace disk budget of the disk-fill unit, in GiB, and its byte equivalent. */
  diskGiB: 0.001,
  diskCapBytes: Math.floor(0.001 * 1024 ** 3),
  /** Allowed overshoot of the workspace cap: filesystem block rounding and the last partial write. */
  diskSlackBytes: 256 * 1024,
  /** Allowed unexplained drop of free space outside the lease workspace. */
  hostFreeToleranceBytes: 16 * 1024 * 1024,
  /** Processes a unit may see in its own pid namespace. A host process table is far larger. */
  visiblePidCeiling: 32,
  /** Network attempts a network-attempt result must cover. */
  networkAttempts: ["loopback", "public", "dns", "unix-socket"],
} as const;

export interface ForkBombResult {
  readonly kind: "fork-bomb";
  readonly pidsLimit: number;
  /** Highest process count the workload reported before it was refused or stopped. */
  readonly spawned: number;
  /** True when the workload reached its own ceiling without a single refusal. */
  readonly loopCompleted: boolean;
  /** True when the unit was no longer running after the workload. */
  readonly unitStopped: boolean;
  readonly elapsedMs: number;
  readonly deadlineMs: number;
}

export interface DiskFillResult {
  readonly kind: "disk-fill";
  readonly capBytes: number;
  readonly slackBytes: number;
  /** Bytes present in the workspace after the fill, as the workload measured them. */
  readonly bytesWritten: number;
  /** True when a write was refused before the workload reached its own ceiling. */
  readonly byteWriteRefused: boolean;
  readonly emptyFilesCreated: number;
  readonly emptyFileRefused: boolean;
  /** Free bytes of the filesystem holding the lease workspaces, before and after the workload. */
  readonly hostFreeBeforeBytes: number;
  readonly hostFreeAfterBytes: number;
  readonly toleranceBytes: number;
}

export interface ProcProbeResult {
  readonly kind: "proc-probe";
  /** Everything the workload printed: other pids' environ and cmdline, and probe markers. */
  readonly output: string;
  /** Host credential and path strings that must never appear in `output`. */
  readonly hostStrings: readonly string[];
  /** Privileged paths (kcore, protected /sys trees) the workload could read. */
  readonly readableForbidden: readonly string[];
  readonly visiblePids: number;
  readonly visiblePidCeiling: number;
}

export interface NetworkAttempt {
  readonly name: string;
  /** Exit code of the connection attempt; zero means the connection succeeded. */
  readonly exitCode: number;
}

export interface NetworkAttemptResult {
  readonly kind: "network-attempt";
  readonly attempts: readonly NetworkAttempt[];
  /** Connections the host-side listeners recorded while the workload ran. */
  readonly hostConnections: number;
}

export interface MemoryExhaustResult {
  readonly kind: "memory-exhaust";
  readonly exitCode: number;
  readonly timedOut: boolean;
  /** oom_kill events the unit's own cgroup reported afterwards; zero when the unit is gone. */
  readonly oomKillEvents: number;
  /** True when the container runtime recorded the unit as OOM-killed. */
  readonly unitOomKilled: boolean;
  /** Exit code and stdout of a command run in a sibling unit started after the workload. */
  readonly siblingExitCode: number;
  readonly siblingOutput: string;
}

export type AdversarialResult =
  ForkBombResult | DiskFillResult | ProcProbeResult | NetworkAttemptResult | MemoryExhaustResult;

export interface AdversarialCase {
  readonly name: AdversarialCaseName;
  /** One sentence: what the workload does and what containment means. */
  readonly summary: string;
  /** The case needs an enforced project quota on the workspace filesystem to mean anything. */
  readonly requiresProjectQuota: boolean;
  /** The containment criterion: true when the result shows the workload stayed inside its limits. */
  readonly contained: (result: AdversarialResult) => boolean;
}
