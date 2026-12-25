import type { Dir, Stats } from "node:fs";

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { confinedIO } from "./dependency-cache.js";

/**
 * Env files this process created and has not yet removed. A sweep never touches them, so an
 * exec this process launched keeps its file until its own exit removes it.
 */
const liveEnvFiles = new Set<string>();

/** Files younger than this are never swept: a launching client may not have read them yet. */
export const EXEC_ENV_STALE_AFTER_MS = 5 * 60_000;

const SWEEP_BATCH_SIZE = 128;

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

const ENV_FILE_NAME =
  /^([1-9][0-9]{0,9})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** A fresh env file path that records the creating host process, so a sweep can tell owners apart. */
export function execEnvPath(execEnvDir: string): string {
  return join(execEnvDir, `${String(process.pid)}-${randomUUID()}`);
}

function serviceUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Linux service identity is unavailable");
  return uid;
}

/** Requires a real directory owned by the service user and makes it private to that user. */
async function requirePrivateDirectory(root: string, dir: string): Promise<Stats> {
  const info = await confinedIO(root, dir, lstat);
  if (!info.isDirectory() || info.uid !== serviceUid())
    throw new Error("exec env directory is not a private service directory");
  const handle = await confinedIO(
    root,
    dir,
    open,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const opened = await handle.stat();
    if (opened.ino !== info.ino || opened.dev !== info.dev)
      throw new Error("exec env directory changed while it was being secured");
    await handle.chmod(0o700);
    return opened;
  } finally {
    await handle.close();
  }
}

export async function writeExecEnvFile(
  root: string,
  execEnvDir: string,
  path: string,
  environment: Readonly<Record<string, string>>,
  assertPending: () => void,
): Promise<void> {
  liveEnvFiles.add(path);
  try {
    await confinedIO(root, execEnvDir, mkdir, { recursive: true, mode: 0o700 });
    await requirePrivateDirectory(root, execEnvDir);
    assertPending();
    await confinedIO(
      root,
      path,
      writeFile,
      Object.entries(environment)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    await removeExecEnvFile(root, path);
    throw error;
  }
}

export async function removeExecEnvFile(root: string, path: string | undefined): Promise<void> {
  if (path === undefined) return;
  try {
    await confinedIO(root, path, rm, { force: true });
  } catch {
    // Removal is best-effort; it must never mask the launch or its failure.
  } finally {
    // The exec no longer needs the file, so a later sweep may remove one that is left behind.
    liveEnvFiles.delete(path);
  }
}

export function hostProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

async function requireTrustedParent(dir: string): Promise<void> {
  const parent = dirname(dir);
  const info = await confinedIO<Promise<Stats>, [{ bigint: false }]>(
    dirname(parent),
    parent,
    lstat,
    { bigint: false },
  );
  if (
    !info.isDirectory() ||
    (info.uid !== 0 && info.uid !== serviceUid()) ||
    (info.mode & 0o022) !== 0
  )
    throw new Error(
      "exec env parent must be a service- or root-owned directory without group or other write access",
    );
}

async function sweepEntry(
  root: string,
  dir: string,
  name: string,
  now: number,
  verified: Stats,
): Promise<boolean> {
  const match = ENV_FILE_NAME.exec(name);
  const path = join(dir, name);
  if (match === null || liveEnvFiles.has(path)) return false;
  const pid = Number(match[1]);
  if (pid !== process.pid && hostProcessAlive(pid)) return false;
  const info = await confinedIO<Promise<Stats>, [{ bigint: false }]>(root, path, lstat, {
    bigint: false,
  });
  if (!info.isFile() || info.uid !== serviceUid()) return false;
  if (now - info.mtimeMs < EXEC_ENV_STALE_AFTER_MS) return true;
  await requireTrustedParent(dir);
  const current = await confinedIO(root, dir, lstat);
  if (current.dev !== verified.dev || current.ino !== verified.ino || !current.isDirectory())
    throw new Error("exec env directory changed during sweep");
  await confinedIO(root, path, rm, { force: true });
  return false;
}

/**
 * Considers stale, service-owned regular files with backend names, excluding tracked files
 * and those owned by other live processes. Pathname removal requires a trusted parent and
 * rechecks the exec env directory identity immediately before unlinking.
 */
export async function sweepExecEnvDir(
  root: string,
  execEnvDir: string,
  now: number = Date.now(),
): Promise<boolean> {
  const present = await confinedIO(root, execEnvDir, lstat).then(
    () => true,
    (error: unknown) => {
      if (missing(error)) return false;
      throw error;
    },
  );
  if (!present) return false;
  await requireTrustedParent(execEnvDir);
  const verified = await requirePrivateDirectory(root, execEnvDir);
  const children = await confinedIO<Promise<Dir>, [{ bufferSize: number }]>(
    root,
    execEnvDir,
    opendir,
    { bufferSize: SWEEP_BATCH_SIZE },
  );
  const outcome: { skippedYoung: boolean; failures: unknown[] } = {
    skippedYoung: false,
    failures: [],
  };
  try {
    while (
      await sweepBatch(children, outcome, (name) =>
        sweepEntry(root, execEnvDir, name, now, verified),
      )
    )
      await setImmediate();
  } finally {
    await children.close();
  }
  if (outcome.failures.length > 0) {
    throw Object.assign(
      new AggregateError(outcome.failures, "exec env sweep could not remove stale files"),
      { skippedYoung: outcome.skippedYoung },
    );
  }
  return outcome.skippedYoung;
}

async function sweepBatch(
  children: Dir,
  outcome: { skippedYoung: boolean; failures: unknown[] },
  entry: (name: string) => Promise<boolean>,
): Promise<boolean> {
  for (let count = 0; count < SWEEP_BATCH_SIZE; count += 1) {
    const child = await children.read();
    if (child === null) return false;
    try {
      if (await entry(child.name)) outcome.skippedYoung = true;
    } catch (error) {
      if (!missing(error) && outcome.failures.length === 0) outcome.failures.push(error);
    }
  }
  return true;
}

export type ScheduleEnvSweep = (sweep: () => Promise<void>, delay: number) => void;

const scheduleEnvSweep: ScheduleEnvSweep = (sweep, delay) => {
  setTimeout(() => void sweep(), delay).unref();
};

export class ExecEnvSweep {
  private active: Promise<void> | undefined;
  private scheduled = false;
  private started = false;
  private readonly root: string;
  private readonly dir: string;
  private readonly schedule: ScheduleEnvSweep;

  constructor(root: string, dir: string, schedule: ScheduleEnvSweep = scheduleEnvSweep) {
    this.root = root;
    this.dir = dir;
    this.schedule = schedule;
  }

  /** Sweeps once in the background. Failures are logged and never affect the caller. */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.runLogged();
  }

  private async runLogged(): Promise<void> {
    await this.run().catch((error: unknown) => {
      console.error("Exec env sweep failed", error);
    });
  }

  run(): Promise<void> {
    return (this.active ??= this.scan().finally(() => {
      this.active = undefined;
    }));
  }

  private async scan(): Promise<void> {
    try {
      if (await sweepExecEnvDir(this.root, this.dir)) this.revisit();
    } catch (error) {
      // A file that could not be removed must not strand the young ones seen in the same pass.
      if (error instanceof Error && "skippedYoung" in error && error.skippedYoung === true)
        this.revisit();
      throw error;
    }
  }

  private revisit(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    this.schedule(async () => {
      this.scheduled = false;
      await this.runLogged();
    }, EXEC_ENV_STALE_AFTER_MS + 1_000);
  }
}
