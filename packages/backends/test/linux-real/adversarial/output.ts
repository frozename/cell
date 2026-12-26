import type { CommandResult } from "@cell/backends";

import type { ExecFailure, ExecutionObservation } from "./types.js";

/** Decode one exec's bytes for line-oriented workload evidence. */
export function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** A numeric `key=value` line, undefined when the line is absent, malformed or unsafe. */
export function numericField(output: string, key: string): number | undefined {
  const prefix = `${key}=`;
  const line = output.split("\n").find((candidate) => candidate.startsWith(prefix));
  const value = line?.slice(prefix.length).trim() ?? "";
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** True only when the completion marker is the final non-empty line, never merely present earlier. */
export function markerIsLast(output: string, marker: string): boolean {
  const lines = output.split("\n").filter((line) => line.trim().length > 0);
  return lines[lines.length - 1]?.trim() === marker;
}

/** The health of one exec, with an unobserved command failing closed on every field. */
export function executionObservation(
  result: CommandResult | undefined,
  output: string,
  completionMarker: string,
): ExecutionObservation {
  return {
    observed: result !== undefined,
    exitCode: result?.code ?? -1,
    timedOut: result?.timedOut ?? true,
    outputTruncated: result?.outputLimitReached ?? true,
    completed: result !== undefined && markerIsLast(output, completionMarker),
  };
}

/** Tools marked `tool-<name>=missing` by a workload script. */
export function missingTools(output: string): string[] {
  return output
    .split("\n")
    .map((line) => /^tool-([A-Za-z0-9+.-]+)=missing$/.exec(line)?.[1])
    .filter((tool): tool is string => tool !== undefined);
}

/** A marked output section, undefined when either sentinel is absent or out of order. */
export function markedSection(output: string, begin: string, end: string): string | undefined {
  const lines = output.split("\n");
  const start = lines.indexOf(begin);
  if (start < 0) return undefined;
  const finish = lines.indexOf(end, start + 1);
  if (finish < 0) return undefined;
  return lines.slice(start + 1, finish).join("\n");
}

/**
 * Names why an exec did not end cleanly, undefined when it exited zero. Podman's own text names the
 * container, so only the fixed name leaves; text that Podman did not write is unknown.
 */
export function classifyExecFailure(
  result: Pick<CommandResult, "code" | "stderr"> | undefined,
): ExecFailure | undefined {
  if (result === undefined) return "unknown";
  if (result.code === 0) return undefined;
  const error = /^Error: .*$/m.exec(text(result.stderr))?.[0];
  if (error === undefined) return "unknown";
  return /exec sessions (?:on running|when their) container|container state improper|container .*is not running/.test(
    error,
  )
    ? "container-not-running"
    : "other-exec-failure";
}
