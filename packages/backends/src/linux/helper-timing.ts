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
   * passes for start-up cost. Null when `firstByteMs` is set, when no byte followed the exit, when
   * the caller had no read waiting on stdout 50 ms after the exit, or when none came within 5 s of it.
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
  readonly postExitCapMs: number;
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
/**
 * After the exit, how long a caller with no read waiting on stdout has to start one. A read already
 * waiting when it lapses is waited for, so a byte from a child still holding stdout is not lost.
 */
const firstByteSettleMs = 50;
/**
 * The longest a record waits after the exit for a read still waiting on stdout, so a pipe held open
 * by a process outside the helper's group cannot withhold it for good. It also bounds a known blind
 * spot: a read abandoned with `releaseLock()`, or a `tee()` branch nobody reads, leaves the wrapped
 * stream's pull waiting, so the read still counts as waiting until this cap.
 */
const postExitWaitCapMs = 5_000;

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
  postExitCapMs: number = postExitWaitCapMs,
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
        postExitCapMs,
      });
      return argv;
    },
  };
}

interface SpawnedHelper {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
}

/** What the wrapped stdout tells the watch about the caller's reads. */
interface StdoutObserver {
  /** A caller's read reached the child's stream and waits on it. */
  readonly reading: () => void;
  /** That read returned a chunk of this many bytes. */
  readonly read: (byteLength: number) => void;
  /** The stream ended, failed or was cancelled. */
  readonly end: () => void;
}

interface Watch extends StdoutObserver {
  readonly exit: () => number;
  readonly lapse: () => void;
  readonly expire: () => void;
  readonly settled: Promise<undefined>;
  readonly firstByteMs: () => number | null;
  readonly postExitFirstByteMs: () => number | null;
}

/** Splits the caller's stdout reads into before and after the exit; one clock, one origin. */
function createWatch(now: () => number, started: number): Watch {
  let firstByteMs: number | null = null;
  let postExitFirstByteMs: number | null = null;
  let exited = false;
  let reading = false;
  let lapsed = false;
  const settled = Promise.withResolvers<undefined>();
  // After the exit the record is final once a byte is seen, or once the window lapses with no read
  // of the caller's waiting on the pipe: a waiting read would still deliver a child's late byte.
  const settle = (): void => {
    const seen = firstByteMs !== null || postExitFirstByteMs !== null;
    if (exited && (seen || (lapsed && !reading))) settled.resolve(undefined);
  };
  return {
    reading: (): void => {
      reading = true;
    },
    read: (byteLength): void => {
      reading = false;
      if (byteLength > 0 && firstByteMs === null && postExitFirstByteMs === null) {
        const elapsed = now() - started;
        if (exited) postExitFirstByteMs = elapsed;
        else firstByteMs = elapsed;
      }
      settle();
    },
    end: (): void => {
      reading = false;
      settled.resolve(undefined);
    },
    exit: (): number => {
      const exitMs = now() - started;
      exited = true;
      settle();
      return exitMs;
    },
    lapse: (): void => {
      lapsed = true;
      settle();
    },
    expire: (): void => {
      settled.resolve(undefined);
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
  observer: StdoutObserver,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      pull: async (controller): Promise<void> => {
        observer.reading();
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            observer.end();
            controller.close();
            return;
          }
          observer.read(chunk.value.byteLength);
          controller.enqueue(chunk.value);
        } catch (error) {
          observer.end();
          throw error;
        }
      },
      cancel: async (reason): Promise<void> => {
        observer.end();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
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
  const stdout = observedStdout(child.stdout, watch);
  void child.exited.then(
    async (exitCode) => {
      const exitMs = watch.exit();
      const timers = [
        setTimeout(watch.lapse, firstByteSettleMs),
        setTimeout(watch.expire, launch.postExitCapMs),
      ];
      await watch.settled;
      for (const timer of timers) clearTimeout(timer);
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
