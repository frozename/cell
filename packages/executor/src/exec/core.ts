import {
  type DataPlaneError,
  type DataPlaneErrorCode,
  type ExecPhase,
  StreamResultSchema,
} from "@cell/contract";
import { Buffer } from "node:buffer";

import type {
  ExecClock,
  ExecOptions,
  ExecPhaseMarks,
  IsolationExit,
  IsolationSpawnOptions,
  StructuredExecResult,
} from "./types.js";

import { isQuotaBreach, needsRetirement } from "../backend.js";
import { scheduleDeadline, systemClock } from "./clock.js";
import { ExecOutput } from "./output.js";

export const execErrors = {
  reject: { code: "reject", sshExit: 65, message: "Environment not allowed" },
  quota: { code: "quota", sshExit: 65, message: "Requested limits exceed the grant" },
  lease_invalid: { code: "lease_invalid", sshExit: 65, message: "Invalid lease" },
  preempted: { code: "preempted", sshExit: 69, message: "Lease preempted" },
  unavailable: { code: "unavailable", sshExit: 69, message: "Execution unavailable" },
} as const satisfies Partial<Record<DataPlaneErrorCode, DataPlaneError>>;

type ErrorCode = keyof typeof execErrors;
type CancellationCode = "lease_invalid" | "preempted" | "unavailable";
type Cancellation = { code: CancellationCode; stopped: Promise<boolean> };
type End =
  | { kind: "exit"; exit: IsolationExit }
  | { kind: "timeout" }
  | { kind: "quota" }
  | { kind: "failed"; retire?: true };
const noUsage: IsolationExit = { rc: 124, cpuS: 0, peakRssKiB: 0 };

function abortCode(signal: AbortSignal): CancellationCode {
  const reason: unknown = signal.reason;
  return reason === "preempted" || reason === "lease_invalid" ? reason : "unavailable";
}

export function rejected(options: ExecOptions): ErrorCode | undefined {
  const { args, limits } = options;
  if (args.timeoutS > limits.timeoutS || args.outputMaxBytes > limits.outputMaxBytes) {
    return "quota";
  }
  if (
    args.env.some(
      ([name, value]) => !options.allowedEnv.has(name) || options.isCredentialValue(value),
    )
  ) {
    return "reject";
  }
  return undefined;
}

/** For options that `rejected` lets pass, so that every property name is in the allowlist. */
export function childEnv({ args }: ExecOptions): Record<string, string> {
  return Object.fromEntries(args.env);
}

function childOptions(options: ExecOptions, signal: AbortSignal): IsolationSpawnOptions {
  const { execId, argv, cwd, stdin, outputMaxBytes, timeoutS } = options.args;
  return {
    execId,
    argv,
    cwd,
    env: childEnv(options),
    stdin: new ReadableStream<Uint8Array>({
      start(controller): void {
        if (stdin !== null) {
          controller.enqueue(Buffer.from(stdin, "base64"));
        }
        controller.close();
      },
    }),
    limits: { ...options.limits, timeoutS, outputMaxBytes },
    signal,
  };
}

function unitKiller(options: ExecOptions): (whole: boolean) => Promise<boolean> {
  let wholeKill: Promise<boolean> | undefined;
  let groupKill: Promise<boolean> | undefined;
  function kill(stop: () => Promise<void>): Promise<boolean> {
    // Publish the shared promise before invoking the backend, which may trigger abort itself.
    return Promise.resolve()
      .then(stop)
      .then(
        () => true,
        () => false,
      );
  }
  return (whole) => {
    if (whole) {
      wholeKill ??= kill(() => options.unit.kill());
      return wholeKill;
    }
    groupKill ??= kill(() => options.unit.kill(options.args.execId));
    return groupKill;
  };
}

// A launch can settle after the deadline or a cancellation ended the exec; its late mark is dropped.
function phaseMarks(marks: ExecPhaseMarks | undefined): (phase: ExecPhase) => void {
  let ended = false;
  return (phase) => {
    if (marks === undefined || ended) return;
    ended = phase === "collect";
    marks.enter(phase);
  };
}

async function waitForExit(
  options: ExecOptions,
  output: ExecOutput,
  signal: AbortSignal,
  observed: (exit: IsolationExit) => void,
  enter: (phase: ExecPhase) => void,
): Promise<End> {
  try {
    enter("spawn");
    const child = await options.unit.spawn(childOptions(options, signal));
    enter("run");
    output.attach(child);
    const reported = await child.exited;
    // Backends can report slightly negative or NaN CPU time; treat it as no usage, not a failure.
    const cpuS = reported.cpuS < 0 || Number.isNaN(reported.cpuS) ? 0 : reported.cpuS;
    const exit = { ...reported, cpuS };
    if (StreamResultSchema.safeParse({ ...exit, secs: 0, timedOut: false }).success) {
      observed(exit);
      return { kind: "exit", exit };
    }
  } catch (error) {
    // Backend errors can contain host details or child-controlled text. Only the quota breach is
    // reported, and only as its code; a backend's demand to retire the slot only as that flag.
    if (isQuotaBreach(error)) return { kind: "quota" };
    if (needsRetirement(error)) return { kind: "failed", retire: true };
  }
  return { kind: "failed" };
}

export function needsWholeUnit(kind: ExecOptions["kind"] | undefined): boolean {
  return kind === "check" || kind === "build";
}

function stopsWholeUnitOnAbort(kind: ExecOptions["kind"], code: CancellationCode): boolean {
  return code !== "unavailable" || needsWholeUnit(kind);
}

function killOnEnd(
  options: ExecOptions,
  end: End,
  kill: (whole: boolean) => Promise<boolean>,
): Promise<boolean> {
  if (needsWholeUnit(options.kind)) {
    return kill(true);
  }
  return end.kind === "exit" ? Promise.resolve(true) : kill(false);
}

function watchCancellation(
  options: ExecOptions,
  disconnect: AbortSignal | undefined,
  controller: AbortController,
  kill: (whole: boolean) => Promise<boolean>,
): { aborted: Promise<undefined>; current(): Cancellation | undefined; dispose(): void } {
  const aborted = Promise.withResolvers<undefined>();
  let cancellation: Cancellation | undefined;
  const cancel = (code: CancellationCode): void => {
    const stopped = kill(stopsWholeUnitOnAbort(options.kind, code));
    cancellation = {
      code,
      stopped:
        cancellation === undefined
          ? stopped
          : Promise.all([cancellation.stopped, stopped]).then(([, success]) => success),
    };
    controller.abort();
    aborted.resolve(undefined);
  };
  const onAbort = (): void => {
    cancel(abortCode(options.signal));
  };
  const onDisconnect = (): void => {
    if (!options.signal.aborted) cancel("unavailable");
  };
  // An abort-once composite would lose lease termination after a disconnect started a group stop.
  options.signal.addEventListener("abort", onAbort, { once: true });
  disconnect?.addEventListener("abort", onDisconnect, { once: true });
  return {
    aborted: aborted.promise,
    current: () => cancellation,
    dispose(): void {
      options.signal.removeEventListener("abort", onAbort);
      disconnect?.removeEventListener("abort", onDisconnect);
    },
  };
}

async function supervise(
  options: ExecOptions,
  output: ExecOutput,
  clock: ExecClock,
  disconnect?: AbortSignal,
): Promise<StructuredExecResult> {
  const started = clock.now();
  const controller = new AbortController();
  const deadline = Promise.withResolvers<End>();
  const kill = unitKiller(options);
  const cancellation = watchCancellation(options, disconnect, controller, kill);
  const stopDeadline = scheduleDeadline(clock, started, options.args.timeoutS * 1000, () => {
    deadline.resolve({ kind: "timeout" });
  });
  const enter = phaseMarks(options.phases);
  let usage = noUsage;
  try {
    const end = await Promise.race([
      waitForExit(
        options,
        output,
        controller.signal,
        (exit) => {
          usage = exit;
        },
        enter,
      ),
      output.failure.then((): End => ({ kind: "failed" })),
      deadline.promise,
      cancellation.aborted,
    ]);
    enter("collect");
    stopDeadline();
    const secs = (clock.now() - started) / 1000;
    if (end !== undefined && end.kind !== "exit") {
      controller.abort();
    }
    const stoppedOnEnd =
      end !== undefined && cancellation.current() === undefined
        ? killOnEnd(options, end, kill)
        : true;
    // A lease-wide cancellation can supersede an in-flight invocation stop.
    const [killed, drained] = await Promise.all([
      Promise.race([stoppedOnEnd, cancellation.aborted]),
      output.drain(clock),
    ]);
    const retire = end?.kind === "failed" && end.retire === true;
    const requested = cancellation.current();
    if (requested !== undefined) {
      const stopped = await requested.stopped;
      const later = cancellation.current();
      return later === undefined || later === requested
        ? refused(output, requested.code, retire || !stopped)
        : refused(output, later.code, retire || !(await later.stopped));
    }
    const stopFailed = killed !== true;
    if (stopFailed || !drained || end === undefined || end.kind === "failed") {
      return refused(output, "unavailable", retire || stopFailed);
    }
    if (end.kind === "quota") return refused(output, "quota", stopFailed);
    const timedOut = end.kind === "timeout";
    const exit = timedOut ? { ...usage, rc: 124 } : end.exit;
    return {
      ok: true,
      result: { ...exit, secs, timedOut },
      outputLimited: output.outputLimited,
      retireSlot: false,
    };
  } finally {
    cancellation.dispose();
    stopDeadline();
  }
}

function refused(output: ExecOutput, code: ErrorCode, retireSlot = false): StructuredExecResult {
  return { ok: false, error: execErrors[code], outputLimited: output.outputLimited, retireSlot };
}

/** Stream capped raw bytes. An optional disconnect cannot override the lease signal. */
export async function runStructuredExec(
  options: ExecOptions,
  disconnect?: AbortSignal,
): Promise<StructuredExecResult> {
  const output = new ExecOutput(options);
  const rejection =
    options.signal.aborted || disconnect?.aborted === true ? undefined : rejected(options);
  if (options.signal.aborted || disconnect?.aborted === true) {
    const code = options.signal.aborted ? abortCode(options.signal) : "unavailable";
    const stopped = !stopsWholeUnitOnAbort(options.kind, code) || (await unitKiller(options)(true));
    return refused(output, options.signal.aborted ? abortCode(options.signal) : code, !stopped);
  }
  if (rejection !== undefined) return refused(output, rejection);
  return await supervise(options, output, options.clock ?? systemClock, disconnect);
}
