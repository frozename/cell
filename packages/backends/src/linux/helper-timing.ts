import { type EnvSource, readEnv } from "@cell/executor";

import type { HelperLauncher } from "./helper-launcher.js";
import type { HelperKind } from "./helper-protocol.js";

export interface HelperTiming {
  readonly kind: HelperKind;
  readonly action: string;
  /** Wall time of `argv()`: the pinned executable and script identity checks plus argv assembly. */
  readonly identityCheckMs: number;
  /** From the spawn call to the spawn call returning. */
  readonly processStartMs: number;
  /** From the spawn call to the first stdout byte; null when none arrived before the exit. */
  readonly firstByteMs: number | null;
  /** From the spawn call to the process exit. */
  readonly exitMs: number;
}

export type HelperTimingSink = (timing: HelperTiming) => void;

/** One shared clock, so a launcher built without timings allocates nothing for it. */
const defaultNow = (): number => performance.now();

const timingLinePrefix = "HELPER_TIMING_JSON ";

function writeTimingLine(timing: HelperTiming): void {
  console.error(timingLinePrefix + JSON.stringify(timing));
}

/** A sink only when CELL_HELPER_TIMINGS is "1"; otherwise nothing is installed at all. */
export function helperTimingSinkFromEnv(source?: EnvSource): HelperTimingSink | undefined {
  return readEnv("CELL_HELPER_TIMINGS", source) === "1" ? writeTimingLine : undefined;
}

interface PendingLaunch {
  readonly key: string;
  readonly kind: HelperKind;
  readonly action: string;
  readonly identityCheckMs: number;
  readonly sink: HelperTimingSink;
  readonly now: () => number;
}

/**
 * Launches whose argv was built but not yet spawned. Empty unless a timed launcher exists, which is
 * what lets `timedHelperSpawn` return at once when timings are off. A launch built but never
 * spawned stays here, so the list is capped.
 */
const pending: PendingLaunch[] = [];
const pendingCap = 1024;
/** After the exit, how long to wait for the stdout observer to see a byte that was already sent. */
const firstByteSettleMs = 50;

function register(launch: PendingLaunch): void {
  pending.push(launch);
  if (pending.length > pendingCap) pending.shift();
}

function takePending(cmd: readonly string[]): PendingLaunch | undefined {
  if (pending.length === 0) return undefined;
  const joined = cmd.join("\0");
  const index = pending.findIndex(({ key }) => joined === key || joined.endsWith(`\0${key}`));
  return index < 0 ? undefined : pending.splice(index, 1)[0];
}

/**
 * Returns `launcher` itself when there is no sink, so a disabled build runs the launcher
 * unchanged. A throwing `argv()` (identity changed) records nothing and rethrows.
 */
export function withHelperTimings(
  launcher: HelperLauncher,
  sink: HelperTimingSink | undefined,
  now: () => number = defaultNow,
): HelperLauncher {
  if (sink === undefined) return launcher;
  return {
    argv: (kind, action, args): string[] => {
      const started = now();
      const argv = launcher.argv(kind, action, args);
      const identityCheckMs = now() - started;
      register({ key: argv.join("\0"), kind, action, identityCheckMs, sink, now });
      return argv;
    },
  };
}

interface SpawnedHelper {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
}

async function observeBytes(
  stream: ReadableStream<Uint8Array>,
  onFirst: () => void,
): Promise<void> {
  try {
    const reader = stream.getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (chunk.value.byteLength > 0) onFirst();
    }
  } catch {
    // The caller's own branch reports a stream failure.
  }
}

async function settledWithin(work: Promise<void>, ms: number): Promise<void> {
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
 * replaced by a tee branch, so the bytes it reads are unchanged. With no timed launcher it is
 * exactly `spawn()`.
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
  let firstByteMs: number | null = null;
  const [observed, passthrough] = child.stdout.tee();
  const drained = observeBytes(observed, () => {
    firstByteMs ??= now() - started;
  });
  void child.exited.then(
    async () => {
      const exitMs = now() - started;
      await settledWithin(drained, firstByteSettleMs);
      const { kind, action, identityCheckMs, sink } = launch;
      sink({ kind, action, identityCheckMs, processStartMs, firstByteMs, exitMs });
    },
    () => undefined,
  );
  return withStdout(child, passthrough);
}
