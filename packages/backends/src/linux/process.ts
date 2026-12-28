import { scheduleDeadline, systemClock, WorkPacer } from "@cell/executor";
import { isAbsolute } from "node:path";

import { helperTimingsActive, timedHelperSpawn } from "./helper-timing.js";
import { MetricsTail } from "./metrics.js";
import { collectStream, releaseChunk } from "./output-buffer.js";

export interface CommandRequest {
  readonly argv: readonly string[];
  readonly stdin?: Uint8Array;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly outputMaxBytes?: number;
  readonly streamsClosedMarker?: string;
  readonly metricsMarker?: string;
  readonly signal?: AbortSignal;
  /** Kill the client if it outlives SIGTERM; `mayKill` says for which Podman commands. */
  readonly escalateKill?: boolean;
  readonly cleanupBudgetMs?: number;
  readonly afterExit?: () => Promise<void>;
  readonly onHostDrainBound?: () => Promise<void>;
  readonly onBackendDeadline?: () => Promise<void>;
  readonly onExit?: () => void;
  /**
   * Receives the actual child exit, even if the command returns an earlier synthetic timeout. A
   * runner calls it as soon as the child exists, so a rejection without it means that none started.
   */
  readonly trackExit?: (exit: Promise<number>, pid: number) => void;
  /**
   * Receives the end of the client's output: that no process holds it any more. The runner then
   * keeps reading, and dropping, what arrives after its drain bounds instead of closing its end.
   */
  readonly trackOutputEnd?: (ended: Promise<void>) => void;
}

export type StreamCommandRequest = Omit<CommandRequest, "stdin"> & {
  readonly stdin?: CommandRequest["stdin"] | ReadableStream<Uint8Array>;
};

export interface CommandResult {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly timedOut: boolean;
  readonly outputLimitReached: boolean;
  /**
   * Output may have been dropped after a drain bound. With a wrapper marker this is diagnostic
   * only (sandboxed code can forge the marker); host management commands do not use a marker.
   */
  readonly streamsClosedByBound: boolean;
  /**
   * Diagnostic cgroup CPU seconds measured across the invocation; zero when unavailable. From the
   * runner it is the wrapper's unit-wide reading, which sandboxed code can forge; for an invocation
   * placed in its own cgroup the backend replaces it with the host's read of that cgroup.
   */
  readonly cpuS: number;
  /**
   * Diagnostic cgroup memory peak; zero when unavailable. From the runner it is the wrapper's
   * reading of the unit's memory.peak, which sandboxed code can forge: the peak since the
   * invocation reset it, or over the lease's whole life when the wrapper cannot reset it. Only
   * where `invocationMemoryPeak` is on does the backend replace it, for an invocation placed in
   * its own cgroup, with the host's read of that cgroup's memory.peak.
   */
  readonly peakRssKiB: number;
}

export type ExitProvenCommandResult = CommandResult & {
  /** False only for a synthetic timeout whose child exit could not be observed in time. */
  readonly exitProven: boolean;
  /** The child exit a runner exposed, even when it settled after the management deadline. */
  readonly exit: Promise<number> | undefined;
};

export interface StreamingCommandResult {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<{
    readonly rc: number;
    /** Diagnostic cgroup CPU seconds measured across the invocation; zero when unavailable. */
    readonly cpuS: number;
    /** Diagnostic cgroup memory peak, as `CommandResult.peakRssKiB`; zero when unavailable. */
    readonly peakRssKiB: number;
    readonly timedOut: boolean;
    readonly outputLimitReached: boolean;
    readonly streamsClosedByBound: boolean;
  }>;
}

type ProcessRead = { readonly done: true } | { readonly done: false; readonly value: Uint8Array };

interface ProcessReader {
  read(): Promise<ProcessRead>;
  cancel(): Promise<void>;
}

interface StreamProgress {
  readonly ended: readonly [Promise<void>, Promise<void>];
  finish(index: 0 | 1): void;
}

function createStreamProgress(): StreamProgress {
  let finishFirst: () => void = () => undefined;
  let finishSecond: () => void = () => undefined;
  return {
    ended: [
      new Promise<void>((resolve) => {
        finishFirst = resolve;
      }),
      new Promise<void>((resolve) => {
        finishSecond = resolve;
      }),
    ],
    finish(index: 0 | 1): void {
      if (index === 0) finishFirst();
      else finishSecond();
    },
  };
}

function processReader(stream: ReadableStream<Uint8Array>): ProcessReader {
  const reader = stream.getReader();
  return {
    read: async (): Promise<ProcessRead> => {
      const result = await reader.read();
      if (result.done) return { done: true };
      if (!(result.value instanceof Uint8Array)) throw new Error("Podman output is not bytes");
      return { done: false, value: result.value };
    },
    cancel: async (): Promise<void> => {
      await reader.cancel();
    },
  };
}

export function podmanFailure(operation: string, result: CommandResult): Error {
  const stderr = new TextDecoder().decode(result.stderr).slice(0, 4096).trim();
  if (result.timedOut)
    return new Error(`${operation} timed out${stderr.length === 0 ? "" : `: ${stderr}`}`);
  return new Error(
    stderr.length === 0
      ? `${operation} failed with exit code ${String(result.code)}`
      : `${operation} failed with exit code ${String(result.code)}: ${stderr}`,
  );
}

const EXIT_PROOF_WAIT_MS = 1_000;

/**
 * Runs a management command and proves whether its child exited before dependent mutations may
 * start. A runner can report its deadline while the child is still exiting; only the child exit
 * it exposes through trackExit can make that synthetic timeout safe to act on.
 */
export async function runCommandWithExitProof(
  run: (request: CommandRequest) => Promise<CommandResult>,
  request: CommandRequest,
  exitWaitMs = EXIT_PROOF_WAIT_MS,
): Promise<ExitProvenCommandResult> {
  let exit: Promise<number> | undefined;
  const result = await run({
    ...request,
    trackExit: (tracked, pid): void => {
      exit = tracked;
      request.trackExit?.(tracked, pid);
    },
  });
  if (!result.timedOut) return { ...result, exitProven: true, exit };
  if (exit === undefined) return { ...result, exitProven: false, exit };
  const exitProven = await waitWithin(exit, exitWaitMs).catch((): boolean => false);
  return { ...result, exitProven, exit };
}

const DEFAULT_OUTPUT_MAX = 1_048_576;

function isClosedInput(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";
}

function spawnClient(
  request: StreamCommandRequest,
): Bun.Subprocess<"ignore" | "pipe", "pipe", "pipe"> {
  return Bun.spawn({
    cmd: [...request.argv],
    env: { ...request.env },
    stdin: request.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

function bunProcess(request: StreamCommandRequest): {
  readonly stdin?: { write(bytes: Uint8Array): Promise<number>; end(): Promise<void> };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly pid: number;
  kill(): void;
} {
  const { signal } = request;
  if (signal?.aborted === true) throw new DOMException("The operation was aborted", "AbortError");
  const child = helperTimingsActive()
    ? timedHelperSpawn(request.argv, () => spawnClient(request))
    : spawnClient(request);
  const stop =
    request.escalateKill === true
      ? escalatingKill(child)
      : (): void => {
          child.kill("SIGTERM");
        };
  if (signal !== undefined) {
    signal.addEventListener("abort", stop, { once: true });
    void child.exited.then(() => {
      signal.removeEventListener("abort", stop);
    });
  }
  const input = child.stdin;
  return {
    ...(input === undefined
      ? {}
      : {
          stdin: {
            write: async (value: Uint8Array): Promise<number> => await input.write(value),
            end: async (): Promise<void> => {
              await input.end();
            },
          },
        }),
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    pid: child.pid,
    kill: stop,
  };
}

/** A stopped client that ignores SIGTERM is killed after this bounded grace. */
const KILL_GRACE_MS = 1_000;

/**
 * Sends SIGTERM now and SIGKILL after the grace unless the child has exited, so a stopped
 * client cannot outlive the stop. It never waits: callers get control back immediately.
 */
function escalatingKill(child: {
  readonly exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
}): () => void {
  let escalation: ReturnType<typeof setTimeout> | undefined;
  return (): void => {
    child.kill("SIGTERM");
    if (escalation !== undefined) return;
    let exited = false;
    const timer = setTimeout(() => {
      if (!exited) child.kill("SIGKILL");
    }, KILL_GRACE_MS);
    escalation = timer;
    timer.unref();
    void child.exited.then(() => {
      exited = true;
      clearTimeout(timer);
    });
  };
}

function launchRequest(request: StreamCommandRequest): ReturnType<typeof bunProcess> {
  for (const marker of [request.metricsMarker, request.streamsClosedMarker]) {
    if (marker !== undefined && !/^[A-Za-z0-9_:-]{1,128}$/.test(marker))
      throw new Error("invalid output marker");
  }
  if (request.argv.length === 0 || !isAbsolute(request.argv[0] ?? ""))
    throw new Error("Podman path must be absolute");
  return bunProcess(request);
}

const HOST_DRAIN_BOUND_MS = 250;
/**
 * How long a settled command waits for its input to finish. A client that outlives its deadline
 * may never read the rest, and its result no longer depends on what it did not read.
 */
const INPUT_SETTLE_BOUND_MS = 250;
const CLEANUP_BUDGET_MS = 3_000;

type ProcessInput = NonNullable<ReturnType<typeof bunProcess>["stdin"]>;

async function writeBytes(input: ProcessInput, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) offset += await input.write(bytes.subarray(offset));
}

function streamInput(
  child: ReturnType<typeof bunProcess>,
  stdin: StreamCommandRequest["stdin"],
): { done: Promise<void>; stop(): void } {
  const reader = stdin instanceof ReadableStream ? stdin.getReader() : undefined;
  const done = writeInput();
  void done.catch(() => undefined);
  return {
    done,
    stop: (): void => {
      if (reader !== undefined) void reader.cancel().catch(() => undefined);
    },
  };

  async function writeInput(): Promise<void> {
    if (stdin === undefined) return;
    if (child.stdin === undefined) throw new Error("Podman stdin pipe unavailable");
    try {
      if (reader === undefined && stdin instanceof Uint8Array) await writeBytes(child.stdin, stdin);
      if (reader !== undefined) {
        for (let item = await reader.read(); !item.done; item = await reader.read())
          await writeBytes(child.stdin, item.value);
      }
      await child.stdin.end();
    } catch (error) {
      if (!isClosedInput(error)) throw error;
    } finally {
      reader?.releaseLock();
    }
  }
}

async function finishStream(
  child: ReturnType<typeof bunProcess>,
  request: StreamCommandRequest,
  readers: ProcessReader[],
  streamProgress: StreamProgress,
  input: ReturnType<typeof streamInput>,
  getDrainTask: () => Promise<void> | undefined,
  drain: () => Promise<void>,
  closeOutputs: () => void,
  flushTail: () => void,
  budget: { count: number; reached: boolean; closed: boolean },
  metrics: { cpuS: number; peakRssKiB: number; closed: boolean },
): Promise<{
  readonly rc: number;
  readonly cpuS: number;
  readonly peakRssKiB: number;
  readonly timedOut: boolean;
  readonly outputLimitReached: boolean;
  readonly streamsClosedByBound: boolean;
}> {
  let stopTimeout: (() => void) | undefined;
  const childExit = child.exited.then((rc) => ({ rc, timedOut: false }));
  const timeout = new Promise<{ rc: number; timedOut: boolean }>((resolve) => {
    if (request.timeoutMs === undefined) return;
    stopTimeout = scheduleDeadline(systemClock, systemClock.now(), request.timeoutMs, () => {
      child.kill();
      resolve({ rc: 124, timedOut: true });
    });
  });
  try {
    const outcome = await (request.timeoutMs === undefined
      ? childExit
      : Promise.race([childExit, timeout]));
    stopTimeout?.();
    input.stop();
    await cleanStreamProcess(request, outcome.timedOut);
    await waitWithin(input.done, INPUT_SETTLE_BOUND_MS);
    const activeDrain = getDrainTask() ?? drain();
    let drained = await waitWithin(Promise.all(streamProgress.ended), HOST_DRAIN_BOUND_MS);
    const streamsClosedByBound = !drained;
    if (!drained) {
      if (!outcome.timedOut) await cleanStreamDrain(request);
      flushTail();
      closeOutputs();
      drained = await waitWithin(activeDrain, HOST_DRAIN_BOUND_MS);
    }
    if (!drained) {
      child.kill();
      if (request.trackOutputEnd === undefined)
        for (const reader of readers) void reader.cancel().catch(() => undefined);
    }
    return {
      rc: outcome.rc,
      cpuS: metrics.cpuS,
      peakRssKiB: metrics.peakRssKiB,
      timedOut: outcome.timedOut,
      outputLimitReached: budget.reached,
      streamsClosedByBound: streamsClosedByBound || metrics.closed,
    };
  } finally {
    stopTimeout?.();
    input.stop();
  }
}

async function cleanStreamProcess(request: StreamCommandRequest, timedOut: boolean): Promise<void> {
  const cleanup = timedOut ? request.onBackendDeadline : request.afterExit;
  if (cleanup !== undefined)
    await requireCleanupWithin(
      cleanup,
      Date.now() + (request.cleanupBudgetMs ?? CLEANUP_BUDGET_MS),
    );
}

async function cleanStreamDrain(request: StreamCommandRequest): Promise<void> {
  if (request.onHostDrainBound !== undefined)
    await requireCleanupWithin(
      request.onHostDrainBound,
      Date.now() + (request.cleanupBudgetMs ?? CLEANUP_BUDGET_MS),
    );
}

function enqueueCapped(
  controller: ReadableStreamDefaultController<Uint8Array>,
  payload: Uint8Array,
  budget: { count: number; reached: boolean; closed: boolean },
  cap: number,
  closeOutputs: () => void,
): void {
  if (budget.closed) {
    releaseChunk(payload);
    return;
  }
  const remaining = Math.max(cap - budget.count, 0);
  const accepted = payload.subarray(0, remaining);
  budget.count += accepted.byteLength;
  if (accepted.byteLength > 0) controller.enqueue(accepted);
  // Output of exactly the cap is within the limit; only a byte beyond it sets the flag.
  if (payload.byteLength > remaining) {
    budget.reached = true;
    closeOutputs();
  }
}

export async function waitWithin<T>(promise: Promise<T>, durationMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => {
            resolve(false);
          },
          Math.max(durationMs, 0),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function requireCleanupWithin(cleanup: () => Promise<void>, deadline: number): Promise<void> {
  try {
    const settled = await waitWithin(cleanup(), Math.max(deadline - Date.now(), 0));
    if (!settled) throw new Error("cleanup deadline expired");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown cleanup failure";
    throw new Error(`slot must be retired: command cleanup could not be proven: ${detail}`, {
      cause: error,
    });
  }
}

export async function runPodmanProcess(request: CommandRequest): Promise<CommandResult> {
  const limit = request.outputMaxBytes ?? DEFAULT_OUTPUT_MAX;
  const result = streamPodmanProcess(request);
  const [stdout, stderr, exit] = await Promise.all([
    collectStream(result.stdout, limit),
    collectStream(result.stderr, limit),
    result.exited,
  ]);
  return {
    code: exit.rc,
    stdout,
    stderr,
    timedOut: exit.timedOut,
    outputLimitReached: exit.outputLimitReached,
    streamsClosedByBound: exit.streamsClosedByBound,
    cpuS: exit.cpuS,
    peakRssKiB: exit.peakRssKiB,
  };
}

interface OutputState {
  readonly budget: { closed: boolean };
  readonly closedOutputs: boolean[];
  readonly controllers: (ReadableStreamDefaultController<Uint8Array> | undefined)[];
  readonly ended: boolean[];
  readonly inFlight: (Promise<void> | undefined)[];
  readonly readers: readonly ProcessReader[];
  readonly streamProgress: StreamProgress;
  pumping: boolean;
}

/** When cleanup cannot be proven the consumer must not wait on streams nobody will drain. */
function failOutputs(error: unknown, state: OutputState): void {
  state.budget.closed = true;
  for (const index of [0, 1] as const) {
    state.streamProgress.finish(index);
    state.ended[index] = true;
    if (state.closedOutputs[index] !== true) state.controllers[index]?.error(error);
    state.closedOutputs[index] = true;
  }
  for (const reader of state.readers) void reader.cancel().catch(() => undefined);
}

type ReadOutput = (
  index: 0 | 1,
  controller: ReadableStreamDefaultController<Uint8Array>,
) => Promise<number>;

async function drainOutput(index: 0 | 1, state: OutputState, read: ReadOutput): Promise<void> {
  await state.inFlight[index];
  // No consumer paces these reads, and a client may write faster than they are dropped.
  const pacer = new WorkPacer(() => undefined);
  while (state.ended[index] !== true) {
    const controller = state.controllers[index];
    if (controller === undefined) return;
    await pacer.spend(await read(index, controller));
  }
}

function outputStream(
  index: 0 | 1,
  state: OutputState,
  readOutput: ReadOutput,
  closeOutputs: () => void,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        state.controllers[index] = controller;
      },
      pull(controller): Promise<void> | undefined {
        if (state.budget.closed || state.pumping) return undefined;
        const task = readOutput(index, controller).then(() => undefined);
        state.inFlight[index] = task;
        return task;
      },
      cancel(): void {
        state.closedOutputs[index] = true;
        closeOutputs();
      },
    },
    { highWaterMark: 1 },
  );
}

export function streamPodmanProcess(request: StreamCommandRequest): StreamingCommandResult {
  const child = launchRequest(request);
  request.trackExit?.(child.exited, child.pid);
  void child.exited.then(() => request.onExit?.());
  const cap = request.outputMaxBytes ?? DEFAULT_OUTPUT_MAX;
  const readers: [ProcessReader, ProcessReader] = [
    processReader(child.stdout),
    processReader(child.stderr),
  ];
  const controllers: (ReadableStreamDefaultController<Uint8Array> | undefined)[] = [];
  const closedOutputs = [false, false];
  const ended = [false, false];
  const budget = { count: 0, reached: false, closed: false };
  const metrics = new MetricsTail(request.metricsMarker, request.streamsClosedMarker);
  const streamProgress = createStreamProgress();
  request.trackOutputEnd?.(Promise.all(streamProgress.ended).then(() => undefined));
  let drainTask: Promise<void> | undefined;
  const state: OutputState = {
    budget,
    closedOutputs,
    controllers,
    ended,
    inFlight: [],
    pumping: false,
    readers,
    streamProgress,
  };

  const drain = async (): Promise<void> => {
    if (drainTask !== undefined) {
      await drainTask;
      return;
    }
    state.pumping = true;
    drainTask = Promise.all(
      ([0, 1] as const).map((index) => drainOutput(index, state, readOutput)),
    ).then(() => undefined);
    await drainTask;
  };
  const closeOutputs = (): void => {
    if (budget.closed) return;
    budget.closed = true;
    for (const index of [0, 1] as const) {
      if (closedOutputs[index] === true) continue;
      controllers[index]?.close();
      closedOutputs[index] = true;
    }
    void drain().catch(() => undefined);
  };
  const finishOutput = (
    index: 0 | 1,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): void => {
    streamProgress.finish(index);
    ended[index] = true;
    const pending = index === 1 ? metrics.finish() : new Uint8Array();
    if (!budget.closed) {
      enqueueCapped(controller, pending, budget, cap, closeOutputs);
      if (closedOutputs[index] !== true) controller.close();
    }
    closedOutputs[index] = true;
  };
  /** Settles with the number of bytes read. */
  const readOutput = async (
    index: 0 | 1,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): Promise<number> => {
    let received = 0;
    try {
      let payload: Uint8Array;
      // The metrics tail can withhold a whole read, and a stream is not pulled again for a pull that
      // delivered nothing, so one pull reads until there are bytes to deliver or the output ends.
      // Once the outputs are closed nothing is delivered, and each read returns to be paced.
      do {
        const result = await readers[index].read();
        if (result.done) {
          finishOutput(index, controller);
          return received;
        }
        received += result.value.byteLength;
        payload = index === 1 ? metrics.push(result.value) : result.value;
        if (payload !== result.value) releaseChunk(result.value);
      } while (payload.byteLength === 0 && !budget.closed);
      enqueueCapped(controller, payload, budget, cap, closeOutputs);
    } catch (error) {
      ended[index] = true;
      streamProgress.finish(index);
      if (!budget.closed) controller.error(error);
      closeOutputs();
    }
    return received;
  };
  const flushTail = (): void => {
    const controller = controllers[1];
    if (!budget.closed && closedOutputs[1] !== true && controller !== undefined)
      enqueueCapped(controller, metrics.finish(), budget, cap, closeOutputs);
  };
  const makeOutput = (index: 0 | 1): ReadableStream<Uint8Array> =>
    outputStream(index, state, readOutput, closeOutputs);

  const stdout = makeOutput(0);
  const stderr = makeOutput(1);
  const input = streamInput(child, request.stdin);
  const exited = finishStream(
    child,
    request,
    readers,
    streamProgress,
    input,
    (): Promise<void> | undefined => drainTask,
    drain,
    closeOutputs,
    flushTail,
    budget,
    metrics,
  ).catch((error: unknown): never => {
    failOutputs(error, state);
    throw error;
  });
  return { stdout, stderr, exited };
}
