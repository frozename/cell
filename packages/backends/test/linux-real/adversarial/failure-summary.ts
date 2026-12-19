import type { AdversarialResult, HostStringKind, ProcProbeResult } from "./types.js";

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
      return {
        memoryMaxBytes: result.memoryMaxBytes,
        memoryMaxEvents: result.memoryMaxEvents,
        oomKillEvents: result.oomKillEvents,
        memoryOomEvents: result.memoryOomEvents ?? null,
        memoryPeakBytes: result.memoryPeakBytes ?? null,
        memoryLimitBytes: result.memoryLimitBytes,
        childExitCode: result.childExitCode,
      };
  }
}

export function describeAdversarialFailure(result: AdversarialResult): string {
  return JSON.stringify({
    case: result.kind,
    failedConditions: failedConditionNames(result),
    ...summaryDetails(result),
  });
}
