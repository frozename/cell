import { isAbsolute } from "node:path";

export interface CommandRequest {
  readonly argv: readonly string[];
  readonly stdin?: Uint8Array;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly outputMaxBytes?: number;
  readonly streamsClosedMarker?: string;
  readonly metricsMarker?: string;
  readonly signal?: AbortSignal;
  readonly afterExit?: () => Promise<void>;
  readonly onDrainTimeout?: () => Promise<void>;
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly timedOut: boolean;
  readonly outputLimitReached: boolean;
  /**
   * Diagnostic only: output from descendants after the relay grace may be dropped. The wrapper
   * marker can be forged by sandboxed code, so this flag must not drive protocol decisions.
   */
  readonly streamsClosedByBound: boolean;
  readonly cpuS: number;
  readonly peakRssKiB: number;
}

export interface StreamingCommandResult {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<{
    readonly rc: number;
    /** Zero when rootless Podman cannot read cgroup v2 cpu.stat. */
    readonly cpuS: number;
    /** Zero when rootless Podman cannot read cgroup v2 memory.peak. */
    readonly peakRssKiB: number;
    readonly timedOut: boolean;
    readonly outputLimitReached: boolean;
  }>;
}

interface ReaderCancellation {
  cancel(): Promise<void>;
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
  if (result.timedOut) return new Error(`${operation} timed out`);
  const stderr = new TextDecoder().decode(result.stderr).slice(0, 4096).trim();
  return new Error(
    stderr.length === 0
      ? `${operation} failed with exit code ${String(result.code)}`
      : `${operation} failed with exit code ${String(result.code)}: ${stderr}`,
  );
}

const DEFAULT_OUTPUT_MAX = 1_048_576;

async function collect(
  stream: ReadableStream<Uint8Array>,
  chunks: Uint8Array[],
  budget: { count: number; cap: number; hit: boolean },
  readers: ReaderCancellation[],
): Promise<void> {
  const reader = stream.getReader();
  readers.push(reader);
  try {
    let done = false;
    while (!done) {
      const read = await reader.read();
      if (read.done) {
        done = true;
        continue;
      }
      const remaining = Math.max(budget.cap - budget.count, 0);
      const accepted = read.value.slice(0, remaining);
      if (accepted.byteLength > 0) {
        chunks.push(accepted);
        budget.count += accepted.byteLength;
      }
      if (read.value.byteLength > remaining || budget.count === budget.cap) budget.hit = true;
    }
  } finally {
    reader.releaseLock();
  }
}

function joinBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function stripSuffix(value: Uint8Array, suffix: Uint8Array): Uint8Array | undefined {
  if (value.byteLength < suffix.byteLength) return undefined;
  const offset = value.byteLength - suffix.byteLength;
  for (let index = 0; index < suffix.byteLength; index += 1) {
    if (value[offset + index] !== suffix[index]) return undefined;
  }
  return value.slice(0, offset);
}

function extractMetrics(
  value: Uint8Array,
  marker: string | undefined,
): { readonly stderr: Uint8Array; readonly cpuS: number; readonly peakRssKiB: number } {
  if (marker === undefined) return { stderr: value, cpuS: 0, peakRssKiB: 0 };
  const text = new TextDecoder().decode(value);
  const prefix = `\n${marker}:metrics:`;
  const start = text.lastIndexOf(prefix);
  if (start < 0 || !text.endsWith("\n")) return { stderr: value, cpuS: 0, peakRssKiB: 0 };
  const values = text.slice(start + prefix.length, -1).split(":");
  const cpuValue = values[0];
  const peakValue = values[1];
  if (
    cpuValue === undefined ||
    peakValue === undefined ||
    !/^\d+$/.test(cpuValue) ||
    !/^\d+$/.test(peakValue)
  )
    return { stderr: value, cpuS: 0, peakRssKiB: 0 };
  const cpuUsec = Number(cpuValue);
  const peakBytes = Number(peakValue);
  if (!Number.isSafeInteger(cpuUsec) || !Number.isSafeInteger(peakBytes))
    return { stderr: value, cpuS: 0, peakRssKiB: 0 };
  return {
    stderr: new TextEncoder().encode(text.slice(0, start)),
    cpuS: cpuUsec / 1_000_000,
    peakRssKiB: Math.floor(peakBytes / 1024),
  };
}

function boundedOutput(
  stdout: Uint8Array,
  stderr: Uint8Array,
  cap: number,
): { readonly stdout: Uint8Array; readonly stderr: Uint8Array; readonly reached: boolean } {
  const reached = stdout.byteLength + stderr.byteLength >= cap;
  const boundedStdout = stdout.slice(0, cap);
  const remaining = Math.max(cap - boundedStdout.byteLength, 0);
  return { stdout: boundedStdout, stderr: stderr.slice(0, remaining), reached };
}

function isClosedInput(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";
}

function bunProcess(request: CommandRequest): {
  readonly stdin?: { write(bytes: Uint8Array): Promise<number>; end(): Promise<void> };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
} {
  const child = Bun.spawn({
    cmd: [...request.argv],
    env: { ...request.env },
    stdin: request.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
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
    kill: (): void => {
      child.kill();
    },
  };
}

function launchRequest(request: CommandRequest): ReturnType<typeof bunProcess> {
  if (request.argv.length === 0 || !isAbsolute(request.argv[0] ?? ""))
    throw new Error("Podman path must be absolute");
  return bunProcess(request);
}

const DRAIN_BOUND_MS = 250;
const CLEANUP_BUDGET_MS = 3_000;

async function writeProcessInput(
  child: ReturnType<typeof bunProcess>,
  request: CommandRequest,
): Promise<void> {
  if (request.stdin === undefined) return;
  if (child.stdin === undefined) throw new Error("Podman stdin pipe unavailable");
  let offset = 0;
  while (offset < request.stdin.byteLength) {
    try {
      offset += await child.stdin.write(request.stdin.slice(offset));
    } catch (error) {
      if (isClosedInput(error)) return;
      throw error;
    }
  }
  await child.stdin.end();
}

async function finishStream(
  child: ReturnType<typeof bunProcess>,
  request: CommandRequest,
  readers: ProcessReader[],
  streamProgress: StreamProgress,
  inputTask: Promise<void>,
  getDrainTask: () => Promise<void> | undefined,
  drain: () => Promise<void>,
  closeOutputs: () => void,
  budget: { count: number; reached: boolean; closed: boolean },
  metrics: { cpuS: number; peakRssKiB: number },
): Promise<{
  readonly rc: number;
  readonly cpuS: number;
  readonly peakRssKiB: number;
  readonly timedOut: boolean;
  readonly outputLimitReached: boolean;
}> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const childExit = child.exited.then((rc) => ({ rc, timedOut: false }));
  const timeout = new Promise<{ rc: number; timedOut: boolean }>((resolve) => {
    if (request.timeoutMs === undefined) return;
    timer = setTimeout(() => {
      child.kill();
      resolve({ rc: 124, timedOut: true });
    }, request.timeoutMs);
  });
  try {
    const outcome = await (request.timeoutMs === undefined
      ? childExit
      : Promise.race([childExit, timeout]));
    if (timer !== undefined) clearTimeout(timer);
    await cleanStreamProcess(request, outcome.timedOut);
    await inputTask;
    let drained = await waitWithin(Promise.all(streamProgress.ended), DRAIN_BOUND_MS);
    if (!drained) {
      if (!outcome.timedOut) await cleanStreamDrain(request);
      closeOutputs();
      const settledDrains = getDrainTask() ?? drain();
      drained = await waitWithin(settledDrains, DRAIN_BOUND_MS);
    }
    if (!drained) {
      child.kill();
      for (const reader of readers) void reader.cancel().catch(() => undefined);
    }
    return {
      rc: outcome.rc,
      cpuS: metrics.cpuS,
      peakRssKiB: metrics.peakRssKiB,
      timedOut: outcome.timedOut,
      outputLimitReached: budget.reached,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function cleanStreamProcess(request: CommandRequest, timedOut: boolean): Promise<void> {
  if (!timedOut && request.afterExit !== undefined)
    await requireCleanupWithin(request.afterExit, Date.now() + CLEANUP_BUDGET_MS);
  if (timedOut) await cleanStreamDrain(request);
}

async function cleanStreamDrain(request: CommandRequest): Promise<void> {
  if (request.onDrainTimeout !== undefined)
    await requireCleanupWithin(request.onDrainTimeout, Date.now() + CLEANUP_BUDGET_MS);
}

function enqueueCapped(
  controller: ReadableStreamDefaultController<Uint8Array>,
  payload: Uint8Array,
  budget: { count: number; reached: boolean; closed: boolean },
  cap: number,
  closeOutputs: () => void,
): void {
  const remaining = Math.max(cap - budget.count, 0);
  const accepted = payload.slice(0, remaining);
  budget.count += accepted.byteLength;
  if (accepted.byteLength > 0) controller.enqueue(accepted);
  if (payload.byteLength > remaining || budget.count === cap) {
    budget.reached = true;
    closeOutputs();
  }
}

async function waitWithin<T>(promise: Promise<T>, durationMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const completed = await Promise.race([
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
  if (timer !== undefined) clearTimeout(timer);
  return completed;
}

async function requireCleanupWithin(cleanup: () => Promise<void>, deadline: number): Promise<void> {
  try {
    const settled = await waitWithin(cleanup(), Math.max(deadline - Date.now(), 0));
    if (!settled) throw new Error("cleanup deadline expired");
  } catch {
    throw new Error("slot must be retired: command cleanup could not be proven");
  }
}

async function drainProcess(
  drains: Promise<unknown>,
  readers: ReaderCancellation[],
  child: ReturnType<typeof bunProcess>,
  request: CommandRequest,
  timedOut: boolean,
  deadline: number,
): Promise<boolean> {
  if (timedOut && request.onDrainTimeout !== undefined)
    await requireCleanupWithin(request.onDrainTimeout, deadline);
  let streamsClosedByBound = !(await waitWithin(
    drains,
    Math.min(DRAIN_BOUND_MS, deadline - Date.now()),
  ));
  if (streamsClosedByBound) {
    if (!timedOut && request.onDrainTimeout !== undefined)
      await requireCleanupWithin(request.onDrainTimeout, deadline);
    streamsClosedByBound = !(await waitWithin(
      drains,
      Math.min(DRAIN_BOUND_MS, deadline - Date.now()),
    ));
  }
  if (streamsClosedByBound) {
    child.kill();
    for (const reader of readers) {
      void reader.cancel().catch(() => undefined);
    }
  }
  return streamsClosedByBound;
}

export async function runPodmanProcess(request: CommandRequest): Promise<CommandResult> {
  const child = launchRequest(request);
  const startedAt = Date.now();
  const operationDeadline =
    startedAt + (request.timeoutMs ?? 0) + CLEANUP_BUDGET_MS + DRAIN_BOUND_MS;
  const markerSuffix =
    request.streamsClosedMarker === undefined
      ? undefined
      : new TextEncoder().encode(`\n${request.streamsClosedMarker}\n`);
  const metricsSuffixLength =
    request.metricsMarker === undefined
      ? 0
      : new TextEncoder().encode(`\n${request.metricsMarker}:metrics:\n`).byteLength + 40;
  const outputCap = request.outputMaxBytes ?? DEFAULT_OUTPUT_MAX;
  const budget = {
    count: 0,
    cap: outputCap + (markerSuffix?.byteLength ?? 0) + metricsSuffixLength,
    hit: false,
  };
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const timeout = { occurred: false };
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const outputDrain = collect(child.stdout, stdoutChunks, budget, readers).catch(() => undefined);
  const errorDrain = collect(child.stderr, stderrChunks, budget, readers).catch(() => undefined);
  const inputTask = (async (): Promise<void> => {
    if (request.stdin === undefined) return;
    if (child.stdin === undefined) throw new Error("Podman stdin pipe unavailable");
    let offset = 0;
    while (offset < request.stdin.byteLength) {
      try {
        offset += await child.stdin.write(request.stdin.slice(offset));
      } catch (error) {
        if (isClosedInput(error)) return;
        throw error;
      }
    }
    await child.stdin.end();
  })();
  const exited = child.exited.then((code) => ({ code }));
  const inputResult = inputTask;
  void inputResult.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<{ code: number }>((resolve) => {
    if (request.timeoutMs === undefined) return;
    timer = setTimeout(() => {
      timeout.occurred = true;
      child.kill();
      resolve({ code: 124 });
    }, request.timeoutMs);
  });
  try {
    const outcome = await (request.timeoutMs === undefined
      ? exited
      : Promise.race([exited, timedOut]));
    const commandTimedOut = timeout.occurred;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (request.afterExit !== undefined && !timeout.occurred)
      await requireCleanupWithin(request.afterExit, operationDeadline);
    await inputResult;
    const drains = Promise.all([outputDrain, errorDrain]);
    const streamsClosedByBound = await drainProcess(
      drains,
      readers,
      child,
      request,
      timeout.occurred,
      operationDeadline,
    );
    const rawStdout = joinBytes(stdoutChunks);
    const rawStderr = joinBytes(stderrChunks);
    const metrics = extractMetrics(rawStderr, request.metricsMarker);
    const cleanedStderr =
      markerSuffix === undefined ? undefined : stripSuffix(metrics.stderr, markerSuffix);
    const wrapperClosedStreams = cleanedStderr !== undefined;
    const actualStderr = cleanedStderr ?? metrics.stderr;
    const bounded = boundedOutput(rawStdout, actualStderr, outputCap);
    return {
      code: commandTimedOut ? 124 : outcome.code,
      stdout: bounded.stdout,
      stderr: bounded.stderr,
      timedOut: commandTimedOut,
      outputLimitReached: budget.hit || bounded.reached,
      streamsClosedByBound: streamsClosedByBound || wrapperClosedStreams,
      cpuS: metrics.cpuS,
      peakRssKiB: metrics.peakRssKiB,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function streamPodmanProcess(request: CommandRequest): StreamingCommandResult {
  const child = launchRequest(request);
  const cap = request.outputMaxBytes ?? DEFAULT_OUTPUT_MAX;
  const readers: [ProcessReader, ProcessReader] = [
    processReader(child.stdout),
    processReader(child.stderr),
  ];
  const controllers: (ReadableStreamDefaultController<Uint8Array> | undefined)[] = [];
  const closedOutputs = [false, false];
  const budget = { count: 0, reached: false, closed: false };
  const metrics = { cpuS: 0, peakRssKiB: 0 };
  const streamProgress = createStreamProgress();
  let stderrTail = new Uint8Array();
  let drainTask: Promise<void> | undefined;

  const collectMetrics = (chunk: Uint8Array, final: boolean): Uint8Array => {
    if (request.metricsMarker === undefined) return chunk;
    const combined = new Uint8Array(stderrTail.byteLength + chunk.byteLength);
    combined.set(stderrTail);
    combined.set(chunk, stderrTail.byteLength);
    if (final) {
      const extracted = extractMetrics(combined, request.metricsMarker);
      metrics.cpuS = extracted.cpuS;
      metrics.peakRssKiB = extracted.peakRssKiB;
      stderrTail = new Uint8Array();
      if (request.streamsClosedMarker === undefined) return extracted.stderr;
      const suffix = new TextEncoder().encode(`\n${request.streamsClosedMarker}\n`);
      return stripSuffix(extracted.stderr, suffix) ?? extracted.stderr;
    }
    const retain = Math.min(combined.byteLength, 128);
    const emitLength = combined.byteLength - retain;
    stderrTail = combined.slice(emitLength);
    return combined.slice(0, emitLength);
  };
  const drain = async (): Promise<void> => {
    await Promise.all(
      readers.map(async (reader, index): Promise<void> => {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            streamProgress.finish(index === 0 ? 0 : 1);
            if (index === 1) collectMetrics(new Uint8Array(), true);
            return;
          }
          if (index === 1) collectMetrics(chunk.value, false);
        }
      }),
    );
  };
  const closeOutputs = (): void => {
    if (budget.closed) return;
    budget.closed = true;
    for (const index of [0, 1] as const) {
      if (closedOutputs[index] === true) continue;
      controllers[index]?.close();
      closedOutputs[index] = true;
    }
    drainTask ??= drain().catch(() => undefined);
  };
  const makeOutput = (index: 0 | 1): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>(
      {
        start(controller): void {
          controllers[index] = controller;
        },
        async pull(controller): Promise<void> {
          if (budget.closed) return;
          try {
            const result = await readers[index].read();
            if (result.done) {
              streamProgress.finish(index);
              closedOutputs[index] = true;
              const pending =
                index === 1 ? collectMetrics(new Uint8Array(), true) : new Uint8Array();
              enqueueCapped(controller, pending, budget, cap, closeOutputs);
              controller.close();
              return;
            }
            const payload = index === 1 ? collectMetrics(result.value, false) : result.value;
            enqueueCapped(controller, payload, budget, cap, closeOutputs);
          } catch (error) {
            controller.error(error);
            closeOutputs();
          }
        },
        cancel(): void {
          closedOutputs[index] = true;
          closeOutputs();
        },
      },
      { highWaterMark: 1 },
    );

  const stdout = makeOutput(0);
  const stderr = makeOutput(1);
  const inputTask = writeProcessInput(child, request);
  void inputTask.catch(() => undefined);
  const exited = finishStream(
    child,
    request,
    readers,
    streamProgress,
    inputTask,
    (): Promise<void> | undefined => drainTask,
    drain,
    closeOutputs,
    budget,
    metrics,
  );
  return { stdout, stderr, exited };
}
