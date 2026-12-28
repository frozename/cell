import { kill } from "node:process";

import type { CommandRequest, CommandResult } from "./process.js";

import { helperTimingsActive, timedHelperSpawn } from "./helper-timing.js";

/**
 * How a tree move helper ended. `exited` and `stopped` are confirmed: the
 * wrapper exited and its whole process group is gone, so the rename has landed
 * or never will. `unconfirmed` means some process of the group may still run.
 */
export type MoveExit =
  | {
      readonly kind: "exited";
      readonly code: number;
      readonly stdout: Uint8Array;
      readonly stderr: Uint8Array;
      readonly outputLimitReached: boolean;
    }
  | { readonly kind: "stopped" }
  | { readonly kind: "unconfirmed" };

/** `signal` stops the helper as its deadline does, and the end is proven the same way. */
export type MoveRequest = CommandRequest & { readonly timeoutMs: number };
export type MoveRunner = (request: MoveRequest) => Promise<MoveExit>;

/** One spawned helper, leading its own process group. */
export interface MoveProcess {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
}

/** Process and clock effects, injectable so the stop sequence is testable with fakes. */
export interface MoveHost {
  /** Must start the helper as the leader of a new process group. */
  spawn(request: MoveRequest): MoveProcess;
  sendSignal(pid: number, signal: "SIGTERM" | "SIGKILL" | 0): void;
  /** Resolves after `ms`, or at once when `cancel` aborts; never rejects. */
  sleep(ms: number, cancel?: AbortSignal): Promise<void>;
}

export type MoveBounds = {
  /** Wait after SIGTERM before the group is killed. */
  readonly termGraceMs: number;
  /** Bounded wait after SIGKILL for the wrapper's exit and an empty group. */
  readonly confirmMs: number;
  readonly pollMs: number;
};

const DEFAULT_BOUNDS: MoveBounds = { termGraceMs: 500, confirmMs: 5_000, pollMs: 100 };
const OUTPUT_CAP = 4096;

function spawnMove(request: MoveRequest): MoveProcess {
  return Bun.spawn({
    cmd: [...request.argv],
    env: { ...request.env },
    cwd: "/",
    stdin: request.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // A new process group, so the helper inside the wrapper dies with it.
    detached: true,
  });
}

const systemHost: MoveHost = {
  spawn: (request) =>
    helperTimingsActive()
      ? timedHelperSpawn(request.argv, () => spawnMove(request))
      : spawnMove(request),
  sendSignal: (pid, signal) => {
    kill(pid, signal);
  },
  sleep: (ms, cancel) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      cancel?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }),
};

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

/** True only when the kernel reports no process left in the group. */
function groupGone(host: MoveHost, pid: number): boolean {
  try {
    host.sendSignal(-pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

function signalGroup(host: MoveHost, pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    host.sendSignal(-pid, signal);
  } catch {
    // An empty group is confirmed below; any other failure leaves it unconfirmed.
  }
}

function capture(
  stream: ReadableStream<Uint8Array>,
  cap: number,
): {
  readonly done: Promise<void>;
  bytes(): Uint8Array;
  readonly limit: { reached: boolean };
} {
  const chunks: Uint8Array[] = [];
  const limit = { reached: false };
  let size = 0;
  const reader = stream.getReader();
  const read = async (): Promise<void> => {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const room = cap - size;
      if (next.value.byteLength > room) limit.reached = true;
      const kept = next.value.subarray(0, Math.max(room, 0));
      chunks.push(kept);
      size += kept.byteLength;
    }
  };
  return {
    done: read().catch(() => undefined),
    bytes: (): Uint8Array => {
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return joined;
    },
    limit,
  };
}

/** Poll until the wrapper has exited and its group is empty, within `budgetMs`. */
async function confirmGone(
  host: MoveHost,
  pid: number,
  exit: { observed: boolean },
  budgetMs: number,
  pollMs: number,
): Promise<boolean> {
  for (let waited = 0; ; waited += pollMs) {
    if (exit.observed && groupGone(host, pid)) return true;
    if (waited >= budgetMs) return false;
    await host.sleep(pollMs);
  }
}

/** TERM, then KILL the whole group, and wait a bounded time for proof it is gone. */
async function stopGroup(
  host: MoveHost,
  pid: number,
  exit: { observed: boolean },
  bounds: MoveBounds,
): Promise<boolean> {
  signalGroup(host, pid, "SIGTERM");
  if (await confirmGone(host, pid, exit, bounds.termGraceMs, bounds.pollMs)) return true;
  signalGroup(host, pid, "SIGKILL");
  return await confirmGone(host, pid, exit, bounds.confirmMs, bounds.pollMs);
}

/**
 * Run one move helper so its exit can be proven. Podman waits on its unshare
 * child, so the wrapper alone is not proof: the helper runs as the leader of
 * its own process group, and after the deadline the whole group is signalled
 * and must be observed empty. Only then may the caller measure where the tree
 * is; anything less is `unconfirmed` and the rename may still land.
 */
export async function runMoveProcess(
  request: MoveRequest,
  host: MoveHost = systemHost,
  bounds: MoveBounds = DEFAULT_BOUNDS,
): Promise<MoveExit> {
  if (request.signal?.aborted === true) return { kind: "stopped" };
  let child: MoveProcess;
  try {
    child = host.spawn(request);
  } catch {
    // Nothing started, so nothing can rename.
    return { kind: "stopped" };
  }
  // A revalidate-adopt helper reports its walk on stdout; every other move prints nothing there.
  const stdout = capture(child.stdout, request.outputMaxBytes ?? OUTPUT_CAP);
  const stderr = capture(child.stderr, OUTPUT_CAP);
  const exit = { observed: false, code: -1 };
  const exited = child.exited.then(
    (code) => {
      exit.observed = true;
      exit.code = code;
    },
    () => undefined,
  );
  const deadline = new AbortController();
  const wake =
    request.signal === undefined
      ? deadline.signal
      : AbortSignal.any([deadline.signal, request.signal]);
  await Promise.race([exited, host.sleep(request.timeoutMs, wake)]);
  deadline.abort();
  if (!exit.observed || !groupGone(host, child.pid)) {
    return (await stopGroup(host, child.pid, exit, bounds))
      ? { kind: "stopped" }
      : { kind: "unconfirmed" };
  }
  // The group is gone, so both pipes are closed; the bound only guards a leak.
  const drain = new AbortController();
  await Promise.race([
    Promise.all([stdout.done, stderr.done]),
    host.sleep(bounds.confirmMs, drain.signal),
  ]);
  drain.abort();
  return {
    kind: "exited",
    code: exit.code,
    stdout: stdout.bytes(),
    stderr: stderr.bytes(),
    outputLimitReached: stdout.limit.reached || stderr.limit.reached,
  };
}

/** The injected move runner, the one that goes with an injected command runner, or the real one. */
export function configuredMoveRunner(internals: {
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
  readonly runMove?: MoveRunner;
}): MoveRunner {
  if (internals.runMove !== undefined) return internals.runMove;
  return internals.run === undefined ? runMoveProcess : commandMoveRunner(internals.run);
}

/**
 * Adapt a plain command runner, which resolves a timeout as soon as it kills
 * the wrapper: it never proves the group is gone, so a timeout, an abort that
 * ended the wrapper or a runner failure is unconfirmed.
 */
export function commandMoveRunner(
  run: (request: CommandRequest) => Promise<CommandResult>,
): MoveRunner {
  return async (request) => {
    let result: CommandResult;
    try {
      result = await run({ ...request, outputMaxBytes: request.outputMaxBytes ?? OUTPUT_CAP });
    } catch {
      return { kind: "unconfirmed" };
    }
    if (result.timedOut || (request.signal?.aborted === true && result.code !== 0))
      return { kind: "unconfirmed" };
    return {
      kind: "exited",
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      outputLimitReached: result.outputLimitReached,
    };
  };
}
