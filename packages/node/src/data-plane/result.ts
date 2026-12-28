import {
  type DataPlaneError,
  encodeDataPlaneError,
  encodeRcTrailer,
  formatTimeoutMarker,
  type StreamResult,
  StreamResultSchema,
} from "@cell/contract";

import type { DataPlaneExecRequest, HandleDataPlaneInput } from "./types.js";

import { ExecTimeline, type ExecTimingOutcome, type ExecTimingSink } from "./exec-timeline.js";
import { maxLineBytes } from "./header-limits.js";
import { ChildStderr } from "./stderr.js";

export const errors = {
  header: { code: "reject", sshExit: 65, message: "Invalid request header" },
  lease_invalid: { code: "lease_invalid", sshExit: 65, message: "Invalid lease" },
  preempted: { code: "preempted", sshExit: 69, message: "Lease preempted" },
  grant: { code: "reject", sshExit: 65, message: "Verb not granted" },
  implementation: { code: "unavailable", sshExit: 69, message: "Verb not implemented" },
  reject: { code: "reject", sshExit: 65, message: "Invalid request arguments or body" },
  quota: { code: "quota", sshExit: 65, message: "Request exceeds lease limits" },
  unavailable: { code: "unavailable", sshExit: 69, message: "Workspace unavailable" },
  bodyBudget: { code: "unavailable", sshExit: 69, message: "Sync body capacity unavailable" },
  capacity: { code: "unavailable", sshExit: 69, message: "Request capacity unavailable" },
  bodyTimeout: { code: "unavailable", sshExit: 69, message: "Request body deadline exceeded" },
  replay: { code: "reject", sshExit: 65, message: "Exec ID already used" },
  backend: { code: "unavailable", sshExit: 69, message: "Backend unavailable" },
  tool: { code: "tool_missing", sshExit: 69, message: "Requested toolchain not verified" },
  policy: { code: "reject", sshExit: 65, message: "Policy refused" },
  operation: { code: "unavailable", sshExit: 69, message: "Operation unavailable" },
} as const satisfies Record<string, DataPlaneError>;

export type Outcome =
  | { readonly ok: false; readonly error: DataPlaneError }
  | { readonly ok: true; readonly stdout: Uint8Array }
  | { readonly ok: true; readonly completed: StreamResult; readonly timeoutLine: string };

export function failure(error: DataPlaneError): Outcome {
  return { ok: false, error };
}

const encoder = new TextEncoder();

function unsignedZero(value: number): number {
  // A negative duration below half a millisecond in magnitude would round to -0 on the wire.
  return value <= 0 && value > -0.0005 ? 0 : value;
}

// Second guard behind the cpuS clamp in packages/executor/src/exec/core.ts.
function cpuSeconds(value: number): number {
  return value < 0 || Number.isNaN(value) ? 0 : unsignedZero(value);
}

export function executionResult(request: DataPlaneExecRequest, value: StreamResult): Outcome {
  const parsed = StreamResultSchema.safeParse({
    ...value,
    secs: unsignedZero(value.secs),
    cpuS: cpuSeconds(value.cpuS),
  });
  if (!parsed.success) return failure(errors.operation);
  const timeoutLine = parsed.data.timedOut
    ? `${formatTimeoutMarker(request.args.argv, request.args.timeoutS)}\n`
    : "";
  return { ok: true, completed: parsed.data, timeoutLine };
}

function timingOutcome(outcome: Outcome): ExecTimingOutcome {
  if (!("completed" in outcome)) return "error";
  return outcome.completed.timedOut ? "timeout" : "exit";
}

export function structuredResult(reply: unknown): Outcome {
  const line = encoder.encode(`${JSON.stringify(reply)}\n`);
  return line.length - 1 <= maxLineBytes ? { ok: true, stdout: line } : failure(errors.operation);
}

export class ReplyPipe {
  private readonly stdout: HandleDataPlaneInput["stdout"];
  private readonly stderr: HandleDataPlaneInput["stderr"];
  private sealed = false;
  private readonly childStderr: ChildStderr;
  private limited = false;
  /** Present only when exec timings are enabled; opened as the request arrives. */
  readonly timeline: ExecTimeline | undefined;

  constructor(
    { stdout, stderr }: Pick<HandleDataPlaneInput, "stdout" | "stderr">,
    timings?: ExecTimingSink,
  ) {
    this.timeline = timings === undefined ? undefined : new ExecTimeline(timings);
    this.stdout = stdout;
    this.stderr = stderr;
    this.childStderr = new ChildStderr(stderr);
  }

  readonly stream = {
    stdout: (bytes: Uint8Array): void => {
      if (!this.sealed) this.stdout(bytes);
    },
    stderr: (retained: Uint8Array, discarded?: Uint8Array): void => {
      if (!this.sealed) this.childStderr.push(retained, discarded);
    },
  };

  limit(value: boolean): void {
    this.limited = value;
  }

  private err(error: DataPlaneError): number {
    let encoded: ReturnType<typeof encodeDataPlaneError>;
    try {
      encoded = encodeDataPlaneError(error);
    } catch {
      encoded = encodeDataPlaneError(errors.operation);
    }
    this.stderr(encoder.encode(encoded.line));
    return encoded.sshExit;
  }

  finish(outcome: Outcome): number {
    this.sealed = true;
    const phases = this.timeline?.close(timingOutcome(outcome));
    this.childStderr.finish();
    if (this.limited) this.stderr(encoder.encode("@@SANDBOX-OUTPUT-LIMIT@@\n"));
    if (!outcome.ok) return this.err(outcome.error);
    if ("completed" in outcome) {
      const { completed, timeoutLine } = outcome;
      const status = phases === undefined ? completed : { ...completed, phases };
      this.stderr(encoder.encode(timeoutLine + encodeRcTrailer(status)));
      return completed.rc;
    }
    this.stdout(outcome.stdout);
    return 0;
  }
}
