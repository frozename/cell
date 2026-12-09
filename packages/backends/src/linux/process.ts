import { isAbsolute } from "node:path";

export interface CommandRequest {
  readonly argv: readonly string[];
  readonly stdin?: Uint8Array;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly outputMaxBytes?: number;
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
}

const DEFAULT_OUTPUT_MAX = 1_048_576;

async function collect(
  stream: ReadableStream<Uint8Array>,
  chunks: Uint8Array[],
  budget: { count: number; cap: number; hit: boolean },
): Promise<void> {
  const reader = stream.getReader();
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

async function drainUntilDeadline(
  drains: Promise<void>,
  timeoutMs: number | undefined,
  startedAt: number,
): Promise<boolean> {
  if (timeoutMs === undefined) {
    await drains;
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(
      () => {
        resolve("deadline");
      },
      Math.max(timeoutMs - (Date.now() - startedAt), 0),
    );
  });
  const outcome = await Promise.race([drains.then(() => "drained" as const), deadline]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome === "deadline";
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

export async function runPodmanProcess(request: CommandRequest): Promise<CommandResult> {
  const startedAt = Date.now();
  const child = launchRequest(request);
  const budget = { count: 0, cap: request.outputMaxBytes ?? DEFAULT_OUTPUT_MAX, hit: false };
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const timeout = { occurred: false };
  const outputDrain = collect(child.stdout, stdoutChunks, budget).catch(() => undefined);
  const errorDrain = collect(child.stderr, stderrChunks, budget).catch(() => undefined);
  const inputTask = (async (): Promise<void> => {
    if (request.stdin === undefined) return;
    if (child.stdin === undefined) throw new Error("Podman stdin pipe unavailable");
    let offset = 0;
    while (offset < request.stdin.byteLength) {
      offset += await child.stdin.write(request.stdin.slice(offset));
    }
    await child.stdin.end();
  })();
  const exited = Promise.all([child.exited, inputTask]).then(([code]) => ({ code }));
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
    if (request.afterExit !== undefined && !timeout.occurred) await request.afterExit();
    const drainExpired = await drainUntilDeadline(
      Promise.all([outputDrain, errorDrain]).then(() => undefined),
      request.timeoutMs,
      startedAt,
    );
    if (drainExpired) {
      timeout.occurred = true;
      child.kill();
      if (request.onDrainTimeout !== undefined) await request.onDrainTimeout();
    } else if (timeout.occurred && request.onDrainTimeout !== undefined) {
      await request.onDrainTimeout();
    }
    return {
      code: timeout.occurred ? 124 : outcome.code,
      stdout: joinBytes(stdoutChunks),
      stderr: joinBytes(stderrChunks),
      timedOut: timeout.occurred,
      outputLimitReached: budget.hit,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
