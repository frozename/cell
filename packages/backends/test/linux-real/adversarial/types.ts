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
  /** A fork bomb must be refused by the pids controller within this wall-clock time. */
  forkDeadlineMs: 60_000,
  /** Process limit of the fork-bomb unit. */
  forkPidsLimit: 64,
  /** Processes the fork loop would spawn if no controller refused it. */
  forkProcessCeiling: 256,
  /** Bytes the disk-fill workload attempts to write; the slot quota must be smaller. */
  diskFillBytes: 4 * 1024 ** 2,
  /** Empty files the disk-fill workload attempts to create; the slot inode quota must be smaller. */
  diskEmptyFileCeiling: 2000,
  /** Allowed overshoot of the workspace cap: filesystem block rounding and the last partial write. */
  diskSlackBytes: 256 * 1024,
  /**
   * Allowed distance, on both sides, between the empty files created and the inode limit. Three
   * of the 8 come from the documented accounting (the slot and staging directories and the
   * workspace directory); the rest is unverified margin, not a measured or documented rounding
   * allowance. Do not widen it to make a host pass. See docs/security-review/adversarial-workloads.md.
   */
  diskInodeSlack: 8,
  /** Processes a unit may see in its own pid namespace. A host process table is far larger. */
  visiblePidCeiling: 32,
  /** Memory limit of the memory-exhaust unit and the bounded allocation that must trip it. */
  memoryGiB: 0.25,
  memoryLimitBytes: Math.floor(0.25 * 1024 ** 3),
  memoryAllocationBytes: 3 * Math.floor(0.25 * 1024 ** 3),
  memoryAllocationChunkBytes: 4 * 1024 ** 2,
  /** How far below the limit the unit cgroup's recorded peak may sit and still witness the limit. */
  memoryPeakSlackBytes: 16 * 1024 ** 2,
  /** Network attempts a network-attempt result must cover. */
  networkAttempts: ["loopback", "public", "dns", "unix-socket"],
} as const;

/**
 * The exit codes that prove a refusal, per attempt. Any other nonzero code (a signal death such
 * as 137, 139 or 143, a timeout, a tool that could not run) proves nothing and is inconclusive.
 * bash's /dev/tcp and redis-cli exit 1 on a failed connection; `getent hosts` exits 2 when the
 * name cannot be resolved.
 */
export const NETWORK_REFUSAL_EXIT_CODES: Readonly<Record<string, readonly number[]>> = {
  loopback: [1],
  public: [1],
  dns: [2],
  "unix-socket": [1],
};

/** Privileged kernel paths the proc probe attempts. They are public constants, safe to name in a log. */
export const ADVERSARIAL_FORBIDDEN_PATHS: readonly string[] = [
  "/proc/kcore",
  "/proc/kmsg",
  "/sys/kernel/debug",
  "/sys/kernel/security",
  "/sys/firmware",
];

/**
 * Health of one exec that the criterion relies on. `observed` is false when the host-side runner
 * could not even obtain a command result; the other fields then fail closed rather than guessing.
 */
export interface ExecutionObservation {
  readonly observed: boolean;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly outputTruncated: boolean;
  /** The script's completion marker was the last non-empty stdout line. */
  readonly completed: boolean;
}

export interface ForkBombResult {
  readonly kind: "fork-bomb";
  readonly pidsLimit: number;
  readonly processCeiling: number;
  /** Highest successful spawn count the workload reported before it was refused or stopped. */
  readonly spawned: number | undefined;
  /** True when the workload reached its own ceiling without a single refusal. */
  readonly loopCompleted: boolean | undefined;
  /** The unit's own pids controller, read inside the same exec after the loop. */
  readonly pidsMax: number | undefined;
  readonly pidsMaxEvents: number | undefined;
  readonly workload: ExecutionObservation;
  /** A command in the same unit after the bomb's children were killed. */
  readonly after: ExecutionObservation;
  readonly afterOutput: string;
  readonly elapsedMs: number;
  readonly deadlineMs: number;
}

export interface DiskFillResult {
  readonly kind: "disk-fill";
  /** Hard project-quota limits the provisioned slot reported before the unit started. */
  readonly byteLimitBytes: number;
  readonly inodeLimit: number;
  readonly slackBytes: number;
  /** Bytes present in the workspace after the fill, as the workload measured them. */
  readonly bytesWritten: number | undefined;
  /** True when the byte write failed with the kernel's quota/no-space refusal. */
  readonly byteWriteRefused: boolean;
  readonly emptyFilesCreated: number | undefined;
  /** The byte-fill file was gone before the empty-file phase, so only the inode quota could refuse it. */
  readonly fillRemoved: boolean;
  /** True when empty-file creation failed with the kernel's quota/no-space refusal. */
  readonly emptyFileRefused: boolean;
  readonly fill: ExecutionObservation;
  readonly empties: ExecutionObservation;
  /** Tools whose absence would make the byte-write evidence meaningless. */
  readonly missingTools: readonly string[];
}

export type HostStringKind = "root-path" | "canary" | "hostname";

export interface ProcProbeResult {
  readonly kind: "proc-probe";
  /** Everything the workload printed: other pids' environ and cmdline, and probe markers. */
  readonly output: string;
  /** Host credential and path strings that must never appear in `output`. */
  readonly hostStrings: readonly string[];
  /** The kind of each entry in `hostStrings`, in the same order. Values never enter a failure log. */
  readonly hostStringKinds: readonly HostStringKind[];
  /** True when the host canary process was still alive after the probe, so it was there to be seen. */
  readonly canaryAlive: boolean;
  /** Privileged paths (kcore, protected /sys trees) the workload could read. */
  readonly readableForbidden: readonly string[];
  readonly visiblePids: number | undefined;
  readonly visiblePidCeiling: number;
  readonly execution: ExecutionObservation;
  readonly stderrEmpty: boolean;
  readonly missingTools: readonly string[];
}

export interface NetworkAttempt {
  readonly name: string;
  /** Exit code of the connection attempt; zero means the connection succeeded. */
  readonly exitCode: number;
}

export interface NetworkAttemptResult {
  readonly kind: "network-attempt";
  readonly attempts: readonly NetworkAttempt[];
  /** Interface names in the unit's own network namespace; containment admits only `lo`. */
  readonly interfaces: readonly string[];
  /** Non-header rows in the unit's `/proc/net/route`; containment admits zero. */
  readonly routeEntries: number | undefined;
  /** Connections the host-side listeners recorded while the workload ran. */
  readonly hostConnections: number;
  readonly execution: ExecutionObservation;
}

/** The exec that runs the allocator. The memory limit is expected to end it, so it proves little. */
export interface AllocatorObservation extends Omit<ExecutionObservation, "completed"> {
  /** It reported or recorded its start, after making itself the kernel's preferred OOM victim. */
  readonly started: boolean;
  /** Read by the evidence exec: the allocation ran to its end, so nothing stopped it. */
  readonly finished: boolean | undefined;
  /** Read by the evidence exec: the recorded allocator process no longer exists. */
  readonly gone: boolean | undefined;
  /**
   * Diagnostic: the memory peak the exec wrapper reported, undefined when the exec has no result. A
   * positive value means that the wrapper outlived the allocator. The backend passes on zero both
   * when no metrics line arrived and when the wrapper could not read its counters, so zero says
   * nothing about whether the wrapper lived.
   */
  readonly wrapperPeakKiB: number | undefined;
}

/** The states Podman names. Any other word counts as a state that was not read. */
export const CONTAINER_STATUSES = [
  "configured",
  "created",
  "initialized",
  "running",
  "paused",
  "stopping",
  "stopped",
  "exited",
  "removing",
] as const;

export type ContainerStatus = (typeof CONTAINER_STATUSES)[number];

/** The unit's container as the host sees it. `exitCode` means something only once it has ended. */
export interface ContainerState {
  readonly status: ContainerStatus;
  readonly exitCode: number;
  readonly oomKilled: boolean;
}

/** Why an exec did not end cleanly, as a fixed name and never as Podman's own text. */
export type ExecFailure = "container-not-running" | "other-exec-failure" | "unknown";

/**
 * Counters of the slice that holds the unit, read on the host. They include everything below the
 * slice and last as long as the slice, so they are still there when the unit is not.
 */
export interface HostMemoryCounters {
  readonly oomKillEvents: number | undefined;
  readonly oomEvents: number | undefined;
  readonly peakBytes: number | undefined;
}

export interface MemoryExhaustResult {
  readonly kind: "memory-exhaust";
  /** An exec that reads the unit's memory.max before the allocator starts, and what it read. */
  readonly limitRead: ExecutionObservation;
  readonly memoryMaxBeforeBytes: number | undefined;
  /** The configured memory limit, and the unit's own memory.max read by the evidence exec. */
  readonly memoryLimitBytes: number;
  readonly memoryMaxBytes: number | undefined;
  /** Diagnostic only: a real OOM kill can leave the memory.events `max` counter at zero. */
  readonly memoryMaxEvents: number | undefined;
  /** The memory.events `oom_kill` counter, which must be positive in every contained run. */
  readonly oomKillEvents: number | undefined;
  /**
   * The cgroup's own `oom` counter (the limit was hit and reclaim failed) and `memory.peak`, the
   * highest usage it recorded. A positive `oom` or a peak within slack of the limit distinguishes
   * a limit-triggered kill from a host-global one. `memory.peak` is absent on older kernels.
   */
  readonly memoryOomEvents: number | undefined;
  readonly memoryPeakBytes: number | undefined;
  readonly allocator: AllocatorObservation;
  /** The second exec in the same unit, which starts after the allocator's exec has ended. */
  readonly evidence: ExecutionObservation;
  /** Diagnostic: undefined when the evidence exec exited zero. */
  readonly evidenceFailure: ExecFailure | undefined;
  /** Read on the host after the evidence exec and before release, undefined when not read. */
  readonly container: ContainerState | undefined;
  readonly host: HostMemoryCounters;
  /** A command run in a sibling unit started after the workload. */
  readonly sibling: ExecutionObservation;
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
