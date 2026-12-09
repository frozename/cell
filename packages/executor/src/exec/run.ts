import {
  type DataPlaneError,
  type DataPlaneErrorCode,
  formatTimeoutMarker,
  StreamResultSchema,
} from "@cell/contract";
import { Buffer } from "node:buffer";

import type {
  ExecClock,
  ExecOptions,
  ExecResult,
  IsolationExit,
  IsolationSpawnOptions,
} from "./types.js";

import { scheduleDeadline, systemClock } from "./clock.js";
import { ExecOutput } from "./output.js";

const errors = {
  reject: { code: "reject", sshExit: 65, message: "Environment not allowed" },
  quota: { code: "quota", sshExit: 65, message: "Requested limits exceed the grant" },
  lease_invalid: { code: "lease_invalid", sshExit: 65, message: "Invalid lease" },
  preempted: { code: "preempted", sshExit: 69, message: "Lease preempted" },
  unavailable: { code: "unavailable", sshExit: 69, message: "Execution unavailable" },
} as const satisfies Partial<Record<DataPlaneErrorCode, DataPlaneError>>;

type ErrorCode = keyof typeof errors;
type CancellationCode = "lease_invalid" | "preempted" | "unavailable";
type Cancellation = { code: CancellationCode; stopped: Promise<boolean> };
type End = { kind: "exit"; exit: IsolationExit } | { kind: "timeout" } | { kind: "failed" };
type Completion =
  | { kind: "error"; code: ErrorCode }
  | { kind: "exit"; exit: IsolationExit; secs: number; timedOut: boolean };

const noUsage: IsolationExit = { rc: 124, cpuS: 0, peakRssKiB: 0 };
const seconds = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 3 });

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
): Promise<ExecResult> {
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
  const finalize = (finished: Completion, retireSlot = false): ExecResult => {
    // Once wire status starts, cancellation belongs to the lease owner, not this exec.
    options.signal.removeEventListener("abort", onAbort);
    return finish(options, output, finished, retireSlot);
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
      return finalize({ kind: "error", code: cancellation.code }, !stopped);
    }
    const stopFailed = killed !== true;
    if (stopFailed || !drained || end === undefined || end.kind === "failed") {
      return finalize({ kind: "error", code: "unavailable" }, stopFailed);
    }
    const timedOut = end.kind === "timeout";
    return finalize({
      kind: "exit",
      exit: timedOut ? { ...usage, rc: 124 } : end.exit,
      secs,
      timedOut,
    });
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    stopDeadline();
  }
}

function finish(
  options: ExecOptions,
  output: ExecOutput,
  finished: Completion,
  retireSlot = false,
): ExecResult {
  output.finish();
  if (finished.kind === "error") {
    const { sshExit, message } = errors[finished.code];
    output.protocol(`@@SANDBOX-ERR ${finished.code} ${message}@@\n`);
    return { sshExit, retireSlot };
  }
  const {
    exit: { rc, cpuS, peakRssKiB },
    secs,
  } = finished;
  if (finished.timedOut) {
    output.protocol(`${formatTimeoutMarker(options.args.argv, options.args.timeoutS)}\n`);
  }
  output.protocol(
    `@@SANDBOX-RC ${String(rc)} ${seconds.format(secs)} ${seconds.format(Math.max(0, cpuS))} ${String(peakRssKiB)}@@\n`,
  );
  return { sshExit: rc, retireSlot };
}

async function cancelBeforeSpawn(options: ExecOptions, output: ExecOutput): Promise<ExecResult> {
  const code = abortCode(options.signal);
  const stopped = !stopsWholeUnitOnAbort(options.kind, code) || (await unitKiller(options)(true));
  return finish(options, output, { kind: "error", code }, !stopped);
}

/** Run one admitted exec request. The synchronous sinks consume or queue bytes in stream order. */
export async function runExec(options: ExecOptions): Promise<ExecResult> {
  const output = new ExecOutput(options);
  const rejection = options.signal.aborted ? undefined : rejected(options);
  if (options.signal.aborted) {
    return await cancelBeforeSpawn(options, output);
  }
  if (rejection !== undefined) {
    return finish(options, output, { kind: "error", code: rejection });
  }
  return await supervise(options, output, options.clock ?? systemClock);
}
