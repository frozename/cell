import {
  type DataPlaneError,
  type DataPlaneErrorCode,
  formatTimeoutMarker,
  StreamResultSchema,
} from "@cell/contract";
import { Buffer } from "node:buffer";

import type { ExecClock, ExecOptions, IsolationExit, IsolationSpawnOptions } from "./types.js";

import { scheduleDeadline, systemClock } from "./clock.js";
import { ExecOutput } from "./output.js";

const errors = {
  reject: { code: "reject", sshExit: 65, message: "Environment not allowed" },
  quota: { code: "quota", sshExit: 65, message: "Requested limits exceed the grant" },
  lease_invalid: { code: "lease_invalid", sshExit: 65, message: "Lease ended" },
  preempted: { code: "preempted", sshExit: 69, message: "Lease preempted" },
  unavailable: { code: "unavailable", sshExit: 69, message: "Execution unavailable" },
} as const satisfies Partial<Record<DataPlaneErrorCode, DataPlaneError>>;

type ErrorCode = keyof typeof errors;
type Cancellation = "lease_invalid" | "preempted" | "unavailable";
type End = { kind: "exit"; exit: IsolationExit } | { kind: "timeout" } | { kind: "failed" };
type Completion =
  | { kind: "error"; code: ErrorCode }
  | { kind: "exit"; exit: IsolationExit; secs: number; timedOut: boolean };

const noUsage: IsolationExit = { rc: 124, cpuS: 0, peakRssKiB: 0 };
const seconds = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 3 });

function abortCode(signal: AbortSignal): Cancellation {
  const reason: unknown = signal.reason;
  return reason === "preempted" || reason === "lease_invalid" ? reason : "unavailable";
}

function rejected(options: ExecOptions): ErrorCode | undefined {
  if (options.signal.aborted) {
    return abortCode(options.signal);
  }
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
  async function kill(execId?: string): Promise<boolean> {
    try {
      if (execId === undefined) {
        await options.unit.kill();
      } else {
        await options.unit.kill(execId);
      }
      return true;
    } catch {
      return false;
    }
  }
  return (whole) => {
    if (whole) {
      wholeKill ??= kill();
      return wholeKill;
    }
    groupKill ??= kill(options.args.execId);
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

function needsWholeUnit(kind: ExecOptions["kind"]): boolean {
  return kind === "check" || kind === "build";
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
): Promise<number> {
  const started = clock.now();
  const controller = new AbortController();
  const deadline = Promise.withResolvers<End>();
  const cancelled = Promise.withResolvers<Cancellation>();
  const kill = unitKiller(options);
  const onAbort = (): void => {
    const code = abortCode(options.signal);
    controller.abort();
    void kill(code !== "unavailable" || needsWholeUnit(options.kind));
    cancelled.resolve(code);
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
    if (typeof end === "string") {
      await output.drain(clock);
      return finish(options, output, { kind: "error", code: end });
    }
    if (end.kind !== "exit") {
      controller.abort();
    }
    const [killed, drained] = await Promise.all([
      Promise.race([killOnEnd(options, end, kill), cancelled.promise]),
      output.drain(clock),
    ]);
    if (typeof killed === "string" || options.signal.aborted) {
      return finish(options, output, { kind: "error", code: abortCode(options.signal) });
    }
    if (!killed || !drained || end.kind === "failed") {
      return finish(options, output, { kind: "error", code: "unavailable" });
    }
    const timedOut = end.kind === "timeout";
    return finish(options, output, {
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

function finish(options: ExecOptions, output: ExecOutput, finished: Completion): number {
  output.finish();
  if (options.signal.aborted) {
    return writeError(output, abortCode(options.signal));
  }
  if (finished.kind === "error") {
    return writeError(output, finished.code);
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
  return rc;
}

function writeError(output: ExecOutput, code: ErrorCode): number {
  const { sshExit, message } = errors[code];
  output.protocol(`@@SANDBOX-ERR ${code} ${message}@@\n`);
  return sshExit;
}

/** Run one admitted exec request. The synchronous sinks consume or queue bytes in stream order. */
export async function runExec(options: ExecOptions): Promise<number> {
  const output = new ExecOutput(options);
  const rejection = rejected(options);
  if (rejection !== undefined || options.signal.aborted) {
    return finish(options, output, { kind: "error", code: rejection ?? abortCode(options.signal) });
  }
  return await supervise(options, output, options.clock ?? systemClock);
}
