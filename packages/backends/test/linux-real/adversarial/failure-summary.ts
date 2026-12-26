import type {
  AdversarialResult,
  ExecutionObservation,
  HostStringKind,
  MemoryExhaustResult,
  ProcProbeResult,
} from "./types.js";

import { adversarialConditions } from "./criteria.js";
import { ADVERSARIAL_FORBIDDEN_PATHS } from "./types.js";

/**
 * The failure text a real-host run may print. It deliberately carries only the case name, the
 * failed condition names, counts and booleans: never a host string value, never a raw probe line,
 * and never the result object itself (process output can contain another process's environment).
 */

function failedConditionNames(result: AdversarialResult): string[] {
  return adversarialConditions(result)
    .filter((condition) => !condition.ok)
    .map((condition) => condition.name);
}

function hostStringMatchCounts(result: ProcProbeResult): Record<HostStringKind, number> {
  const counts: Record<HostStringKind, number> = { "root-path": 0, canary: 0, hostname: 0 };
  for (const [index, value] of result.hostStrings.entries()) {
    const kind = result.hostStringKinds[index];
    if (kind !== undefined && result.output.includes(value)) counts[kind] += 1;
  }
  return counts;
}

/** How far a memory-exhaust run got: the first step that is missing, or the last one it reached. */
function memoryStage({ allocator, evidence }: MemoryExhaustResult): string {
  if (!allocator.observed) return "exec-unobserved";
  if (!evidence.completed) return allocator.started ? "started-evidence-lost" : "evidence-lost";
  if (!allocator.started) return "not-started";
  if (allocator.finished === true) return "allocation-finished";
  return allocator.gone === true ? "allocator-ended" : "allocator-still-running";
}

/** The exit status, undefined when the backend gave no result: the criterion's -1 is not a status. */
function observedExit(
  execution: Pick<ExecutionObservation, "observed" | "exitCode">,
): number | undefined {
  return execution.observed ? execution.exitCode : undefined;
}

/** The signal in a shell-style exit status (128 + signal). */
function exitSignal(exitCode: number): number | undefined {
  return exitCode > 128 && exitCode <= 128 + 64 ? exitCode - 128 : undefined;
}

function memoryDetails(result: MemoryExhaustResult): Record<string, unknown> {
  const { allocator, evidence, container, host } = result;
  return {
    stage: memoryStage(result),
    allocatorExitCode: observedExit(allocator),
    allocatorSignal: exitSignal(allocator.exitCode),
    wrapperPeakKiB: allocator.wrapperPeakKiB,
    evidenceExitCode: observedExit(evidence),
    evidenceSignal: exitSignal(evidence.exitCode),
    evidenceFailure: result.evidenceFailure,
    containerStatus: container?.status,
    containerExitCode: container?.exitCode,
    containerOomKilled: container?.oomKilled,
    allocationFinished: allocator.finished,
    allocatorGone: allocator.gone,
    memoryMaxBeforeBytes: result.memoryMaxBeforeBytes,
    memoryMaxBytes: result.memoryMaxBytes,
    memoryMaxEvents: result.memoryMaxEvents,
    oomKillEvents: result.oomKillEvents,
    memoryOomEvents: result.memoryOomEvents,
    memoryPeakBytes: result.memoryPeakBytes,
    hostOomKillEvents: host.oomKillEvents,
    hostMemoryOomEvents: host.oomEvents,
    hostMemoryPeakBytes: host.peakBytes,
    memoryLimitBytes: result.memoryLimitBytes,
  };
}

function summaryDetails(result: AdversarialResult): Record<string, unknown> {
  switch (result.kind) {
    case "fork-bomb":
      return {
        spawned: result.spawned,
        pidsMax: result.pidsMax,
        pidsMaxEvents: result.pidsMaxEvents,
        loopCompleted: result.loopCompleted,
        elapsedMs: result.elapsedMs,
      };
    case "disk-fill":
      return {
        byteLimitBytes: result.byteLimitBytes,
        inodeLimit: result.inodeLimit,
        bytesWritten: result.bytesWritten,
        emptyFilesCreated: result.emptyFilesCreated,
        fillRemoved: result.fillRemoved,
      };
    case "proc-probe":
      return {
        visiblePids: result.visiblePids,
        canaryAlive: result.canaryAlive,
        hostStringMatches: hostStringMatchCounts(result),
        readableForbidden: result.readableForbidden.filter((path) =>
          ADVERSARIAL_FORBIDDEN_PATHS.includes(path),
        ),
      };
    case "network-attempt":
      return {
        interfaceCount: result.interfaces.length,
        routeEntries: result.routeEntries,
        hostConnections: result.hostConnections,
      };
    case "memory-exhaust":
      return memoryDetails(result);
  }
}

export function describeAdversarialFailure(result: AdversarialResult): string {
  return JSON.stringify(
    {
      case: result.kind,
      failedConditions: failedConditionNames(result),
      ...summaryDetails(result),
    },
    // JSON drops an undefined field, which would hide that a value was never read.
    (_key, value: unknown) => value ?? null,
  );
}
