import { isAbsolute } from "node:path";

export interface CommandRequest {
  readonly argv: readonly string[];
  readonly stdin?: Uint8Array;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly outputMaxBytes?: number;
  readonly streamsClosedMarker?: string;
  readonly signal?: AbortSignal;
  readonly afterExit?: () => Promise<void>;
  readonly onDrainTimeout?: () => Promise<void>;
  readonly onExit?: () => void;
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
}

interface ReaderCancellation {
  cancel(): Promise<void>;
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
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown cleanup failure";
    throw new Error(`slot must be retired: command cleanup could not be proven: ${detail}`, {
      cause: error,
    });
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
  void child.exited.then(() => request.onExit?.());
  const startedAt = Date.now();
  const operationDeadline =
    startedAt + (request.timeoutMs ?? 0) + CLEANUP_BUDGET_MS + DRAIN_BOUND_MS;
  const markerSuffix =
    request.streamsClosedMarker === undefined
      ? undefined
      : new TextEncoder().encode(`\n${request.streamsClosedMarker}\n`);
  const outputCap = request.outputMaxBytes ?? DEFAULT_OUTPUT_MAX;
  const budget = {
    count: 0,
    cap: outputCap + (markerSuffix?.byteLength ?? 0),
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
    const cleanedStderr =
      markerSuffix === undefined ? undefined : stripSuffix(rawStderr, markerSuffix);
    const wrapperClosedStreams = cleanedStderr !== undefined;
    const bounded = boundedOutput(rawStdout, cleanedStderr ?? rawStderr, outputCap);
    return {
      code: commandTimedOut ? 124 : outcome.code,
      stdout: bounded.stdout,
      stderr: bounded.stderr,
      timedOut: commandTimedOut,
      outputLimitReached: budget.hit || bounded.reached,
      streamsClosedByBound: streamsClosedByBound || wrapperClosedStreams,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
