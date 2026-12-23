import { type EnvSource, readEnv } from "@cell/executor";

import type { HelperLauncher } from "./helper-launcher.js";
import type { HelperKind } from "./helper-protocol.js";

/**
 * How the helper was started. `source` runs the TypeScript helper source under the running Bun, so
 * every launch transpiles it and `argv()` re-checks no identity. `entry-compiled` and `entry-script`
 * run the host's own image (a compiled executable, or a bundled script under a pinned executable)
 * and re-check the pinned identity on every `argv()` call.
 */
export type HelperLaunchMode = "source" | "entry-compiled" | "entry-script";

export interface HelperTiming {
  readonly kind: HelperKind;
  readonly action: string;
  readonly mode: HelperLaunchMode;
  /** Wall time of `argv()`: the pinned executable and script identity checks plus argv assembly. */
  readonly identityCheckMs: number;
  /** From the spawn call to the spawn call returning. */
  readonly processStartMs: number;
  /** From the spawn call to the first stdout byte the caller read before the exit; null when none. */
  readonly firstByteMs: number | null;
  /**
   * A first byte read only after the exit (a child still holding stdout), kept apart so it never
   * passes for start-up cost. Null when `firstByteMs` is set or no byte followed the exit.
   */
  readonly postExitFirstByteMs: number | null;
  /** From the spawn call to the process exit. */
  readonly exitMs: number;
  /**
   * What the process's `exited` resolved with: its exit status, or 128 plus the signal number for
   * a helper killed by a signal. What counts as success is per action (`pending` exits 1 when a
   * marker is present), so the status labels the launch's outcome without judging it.
   */
  readonly exitCode: number;
}

export type HelperTimingSink = (timing: HelperTiming) => void;

/** One shared clock, so a launcher built without timings allocates nothing for it. */
const defaultNow = (): number => performance.now();

export const helperTimingLinePrefix = "HELPER_TIMING_JSON ";

function writeTimingLine(timing: HelperTiming): void {
  console.error(helperTimingLinePrefix + JSON.stringify(timing));
}

/** A sink only when CELL_HELPER_TIMINGS is "1"; otherwise nothing is installed at all. */
export function helperTimingSinkFromEnv(source?: EnvSource): HelperTimingSink | undefined {
  return readEnv("CELL_HELPER_TIMINGS", source) === "1" ? writeTimingLine : undefined;
}

interface PendingLaunch {
  readonly key: string;
  readonly kind: HelperKind;
  readonly action: string;
  readonly mode: HelperLaunchMode;
  readonly identityCheckMs: number;
  /** The `now()` reading when `argv()` returned. */
  readonly builtAt: number;
  readonly sink: HelperTimingSink;
  readonly now: () => number;
}

/**
 * Launches whose argv was built but not yet spawned. Empty unless a timed launcher exists, which is
 * what lets `timedHelperSpawn` return at once when timings are off. A launch built but never
 * spawned (aborted, or rejected before the spawn) expires, and the list is capped.
 */
const pending: PendingLaunch[] = [];
const pendingCap = 1024;
/** `argv()` and its spawn are microseconds apart on every launch path; an older entry never spawned. */
const pendingTtlMs = 10_000;
/** After the exit, how long to wait for the caller to read a byte or the end of stdout. */
const firstByteSettleMs = 50;

function register(launch: PendingLaunch): void {
  pending.push(launch);
  if (pending.length > pendingCap) pending.shift();
}

/** True only while a timed launcher has built an argv that is not yet spawned. */
export function helperTimingsActive(): boolean {
  return pending.length > 0;
}

function dropExpired(): void {
  for (let index = pending.length - 1; index >= 0; index--) {
    const launch = pending[index];
    if (launch !== undefined && launch.now() - launch.builtAt > pendingTtlMs)
      pending.splice(index, 1);
  }
}

function takePending(cmd: readonly string[]): PendingLaunch | undefined {
  if (pending.length === 0) return undefined;
  dropExpired();
  const joined = cmd.join("\0");
  // The most recent match, so an identical argv left unspawned never lends this spawn its numbers.
  const index = pending.findLastIndex(({ key }) => joined === key || joined.endsWith(`\0${key}`));
  return index < 0 ? undefined : pending.splice(index, 1)[0];
}

/**
 * Returns `launcher` itself when there is no sink, so a disabled build runs the launcher
 * unchanged. A throwing `argv()` (identity changed) records nothing and rethrows.
 */
export function withHelperTimings(
  launcher: HelperLauncher,
  mode: HelperLaunchMode,
  sink: HelperTimingSink | undefined,
  now: () => number = defaultNow,
): HelperLauncher {
  if (sink === undefined) return launcher;
  return {
    argv: (kind, action, args): string[] => {
      const started = now();
      const argv = launcher.argv(kind, action, args);
      const builtAt = now();
      register({
        key: argv.join("\0"),
        kind,
        action,
        mode,
        identityCheckMs: builtAt - started,
        builtAt,
        sink,
        now,
      });
      return argv;
    },
  };
}

interface SpawnedHelper {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
}

interface Watch {
  readonly bytes: () => void;
  readonly end: () => void;
  readonly exit: () => number;
  readonly settled: Promise<undefined>;
  readonly firstByteMs: () => number | null;
  readonly postExitFirstByteMs: () => number | null;
}

/** Splits the caller's stdout reads into before and after the exit; one clock, one origin. */
function createWatch(now: () => number, started: number): Watch {
  let firstByteMs: number | null = null;
  let postExitFirstByteMs: number | null = null;
  let exited = false;
  const settled = Promise.withResolvers<undefined>();
  return {
    bytes: (): void => {
      if (firstByteMs !== null || postExitFirstByteMs !== null) return;
      const elapsed = now() - started;
      if (!exited) {
        firstByteMs = elapsed;
        return;
      }
      postExitFirstByteMs = elapsed;
      settled.resolve(undefined);
    },
    end: (): void => {
      settled.resolve(undefined);
    },
    exit: (): number => {
      exited = true;
      return now() - started;
    },
    settled: settled.promise,
    firstByteMs: (): number | null => firstByteMs,
    postExitFirstByteMs: (): number | null => postExitFirstByteMs,
  };
}

/**
 * The caller's own stdout, read only when the caller reads (high-water mark 0), so backpressure and
 * buffering are the child pipe's and the caller's output cap still bounds what is pulled. No second
 * reader drains the pipe.
 */
function observedStdout(
  source: ReadableStream<Uint8Array>,
  onBytes: () => void,
  onEnd: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      pull: async (controller): Promise<void> => {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            onEnd();
            controller.close();
            return;
          }
          if (chunk.value.byteLength > 0) onBytes();
          controller.enqueue(chunk.value);
        } catch (error) {
          onEnd();
          throw error;
        }
      },
      cancel: async (reason): Promise<void> => {
        onEnd();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

async function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function withStdout<T extends object>(child: T, stdout: ReadableStream<Uint8Array>): T {
  return new Proxy(child, {
    get: (target, property): unknown => {
      if (property === "stdout") return stdout;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
    },
  });
}

/**
 * Runs `spawn`, and when `cmd` is the argv a timed launcher just built, reports the process start,
 * first stdout byte and exit of that very spawn. The caller gets the same process with its stdout
 * wrapped so its own reads are observed; the bytes are unchanged. With no timed launcher it is
 * exactly `spawn()`. Callers check `helperTimingsActive()` first so a disabled build never reaches
 * here and allocates no closure.
 */
export function timedHelperSpawn<T extends SpawnedHelper>(
  cmd: readonly string[],
  spawn: () => T,
): T {
  const launch = takePending(cmd);
  if (launch === undefined) return spawn();
  const { now } = launch;
  const started = now();
  const child = spawn();
  const processStartMs = now() - started;
  const watch = createWatch(now, started);
  const stdout = observedStdout(child.stdout, watch.bytes, watch.end);
  void child.exited.then(
    async (exitCode) => {
      const exitMs = watch.exit();
      await settledWithin(watch.settled, firstByteSettleMs);
      const { kind, action, mode, identityCheckMs, sink } = launch;
      sink({
        kind,
        action,
        mode,
        identityCheckMs,
        processStartMs,
        firstByteMs: watch.firstByteMs(),
        postExitFirstByteMs: watch.postExitFirstByteMs(),
        exitMs,
        exitCode,
      });
    },
    () => undefined,
  );
  return withStdout(child, stdout);
}
