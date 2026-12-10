import { type DataPlaneError, type DataPlaneErrorCode, StreamResultSchema } from "@cell/contract";
import { Buffer } from "node:buffer";

import type {
  ExecClock,
  ExecOptions,
  IsolationExit,
  IsolationSpawnOptions,
  StructuredExecResult,
} from "./types.js";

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
type End = { kind: "exit"; exit: IsolationExit } | { kind: "timeout" } | { kind: "failed" };
const noUsage: IsolationExit = { rc: 124, cpuS: 0, peakRssKiB: 0 };

function abortCode(signal: AbortSignal): CancellationCode {
  const reason: unknown = signal.reason;
  return reason === "preempted" || reason === "lease_invalid" ? reason : "unavailable";
}

function rejected(options: ExecOptions): ErrorCode | undefined {
  const { args, limits } = options;
  if (args.timeoutS > limits.timeoutS || args.outputMaxBytes > limits.outputMaxBytes) {
    return "quota";
  }
  if (
    Object.entries(args.env).some(
      ([key, value]) => !options.allowedEnv.has(key) || options.isCredentialValue(value),
    )
  ) {
    return "reject";
  }
  return undefined;
}

function childOptions(options: ExecOptions, signal: AbortSignal): IsolationSpawnOptions {
  const { execId, argv, cwd, env, stdin, outputMaxBytes, timeoutS } = options.args;
  return {
    execId,
    argv,
    cwd,
    env,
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

async function waitForExit(
  options: ExecOptions,
  output: ExecOutput,
  signal: AbortSignal,
  observed: (exit: IsolationExit) => void,
): Promise<End> {
  try {
    const child = await options.unit.spawn(childOptions(options, signal));
    output.attach(child);
    const exit = await child.exited;
    if (StreamResultSchema.safeParse({ ...exit, secs: 0, timedOut: false }).success) {
      observed(exit);
      return { kind: "exit", exit };
    }
  } catch {
    // Backend errors can contain host details or child-controlled text.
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

async function supervise(
  options: ExecOptions,
  output: ExecOutput,
  clock: ExecClock,
): Promise<StructuredExecResult> {
  const started = clock.now();
  const controller = new AbortController();
  const deadline = Promise.withResolvers<End>();
  const cancelled = Promise.withResolvers<undefined>();
  const kill = unitKiller(options);
  let cancellation: Cancellation | undefined;
  const onAbort = (): void => {
    const code = abortCode(options.signal);
    cancellation = { code, stopped: kill(stopsWholeUnitOnAbort(options.kind, code)) };
    controller.abort();
    cancelled.resolve(undefined);
  };
  options.signal.addEventListener("abort", onAbort, { once: true });
  const stopDeadline = scheduleDeadline(clock, started, options.args.timeoutS * 1000, () => {
    deadline.resolve({ kind: "timeout" });
  });
  let usage = noUsage;
  try {
    const end = await Promise.race([
      waitForExit(options, output, controller.signal, (exit) => {
        usage = exit;
      }),
      output.failure.then((): End => ({ kind: "failed" })),
      deadline.promise,
      cancelled.promise,
    ]);
    stopDeadline();
    const secs = (clock.now() - started) / 1000;
    if (end !== undefined && end.kind !== "exit") {
      controller.abort();
    }
    const stoppedOnEnd =
      end !== undefined && cancellation === undefined ? killOnEnd(options, end, kill) : true;
    // A lease-wide cancellation can supersede an in-flight invocation stop.
    const [killed, drained] = await Promise.all([
      Promise.race([stoppedOnEnd, cancelled.promise]),
      output.drain(clock),
    ]);
    if (cancellation !== undefined) {
      const stopped = await cancellation.stopped;
      return refused(output, cancellation.code, !stopped);
    }
    const stopFailed = killed !== true;
    if (stopFailed || !drained || end === undefined || end.kind === "failed") {
      return refused(output, "unavailable", stopFailed);
    }
    const timedOut = end.kind === "timeout";
    const exit = timedOut ? { ...usage, rc: 124 } : end.exit;
    return {
      ok: true,
      result: { ...exit, secs, timedOut },
      outputLimited: output.outputLimited,
      retireSlot: false,
    };
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    stopDeadline();
  }
}

function refused(output: ExecOutput, code: ErrorCode, retireSlot = false): StructuredExecResult {
  return { ok: false, error: execErrors[code], outputLimited: output.outputLimited, retireSlot };
}

export async function execute(
  options: ExecOptions,
  output: ExecOutput,
): Promise<StructuredExecResult> {
  const rejection = options.signal.aborted ? undefined : rejected(options);
  if (options.signal.aborted) {
    const code = abortCode(options.signal);
    const stopped = !stopsWholeUnitOnAbort(options.kind, code) || (await unitKiller(options)(true));
    return refused(output, code, !stopped);
  }
  if (rejection !== undefined) return refused(output, rejection);
  return await supervise(options, output, options.clock ?? systemClock);
}

/** Run one admitted exec, writing only capped raw child bytes to the synchronous sinks. */
export async function runStructuredExec(options: ExecOptions): Promise<StructuredExecResult> {
  return await execute(options, new ExecOutput(options));
}
