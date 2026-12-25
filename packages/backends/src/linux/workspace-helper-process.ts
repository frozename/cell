import {
  type PrepareWorkspacePublication,
  scheduleDeadline,
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  systemClock,
} from "@cell/executor";
import { createHash } from "node:crypto";
import { kill } from "node:process";
import { fileURLToPath } from "node:url";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { helperTimingsActive, timedHelperSpawn } from "./helper-timing.js";
import { podmanFailure } from "./process.js";
import {
  batchExit,
  frameLength,
  maxHeaderBytes,
  publicationPermitByte,
  stagingPlacedByte,
  stagingPlacedBytes,
  stagingReadyByte,
  type WorkspaceUpload,
} from "./workspace-protocol.js";

export const workspaceHelperSource = fileURLToPath(
  new URL("./workspace-helper.ts", import.meta.url),
);
const eofGraceMs = 1_000;
const signalGraceMs = 200;
const diagnosticCap = 4096;

export class WorkspaceHelperUnproven extends SyncUnavailable {}

/** The helper's batch key: the lease-derived hash every stage and marker name uses. */
function batchKey(leaseId: string): string {
  return createHash("sha256").update(leaseId).digest("hex");
}

export function helperArguments(
  launcher: HelperLauncher,
  action:
    | "apply"
    | "publish"
    | "sweep"
    | "pending"
    | "clear"
    | "measure-tree"
    | "remove-tree"
    | "adopt-tree"
    | "quarantine-tree"
    | "revalidate-adopt"
    | "inspect"
    | "revalidate",
  path: string,
  leaseId: string,
  /** Directory name under `path` a tree action walks. Defaults to the lease id. */
  treeName?: string,
  /** Rename target for a tree move: the adopted lease id, or a quarantine name. */
  targetId?: string,
  /**
   * Directory a quarantine renames into, for a quarantined slot tree whose leaf
   * moves to the workspace root. Defaults to `path/.quarantine`; an adoption
   * always renames within its parent, so it never passes one.
   */
  targetParent?: string,
): string[] {
  const adoption = action === "adopt-tree" || action === "revalidate-adopt";
  if (adoption && targetId === undefined)
    throw new TypeError("workspace adoption needs a target lease id");
  const key = batchKey(leaseId);
  const tree =
    action === "measure-tree" || action === "remove-tree" || action === "quarantine-tree";
  const args = [path, key, ...(tree ? [treeName ?? leaseId] : [])];
  if (adoption) args.push(treeName ?? leaseId, String(targetId));
  if (action === "quarantine-tree" && targetId !== undefined) args.push(targetId);
  if (action === "quarantine-tree" && targetParent !== undefined) args.push(targetParent);
  return launcher.argv("workspace", action, args);
}

/**
 * The adoption revalidate launch: the walked workspace, then the directory whose stage holds
 * the lease's publish marker, which the helper checks before the walk. Without a marker
 * directory the lease has no tree position and the helper walks only.
 */
export function revalidateArguments(
  launcher: HelperLauncher,
  workspace: string,
  leaseId: string,
  markerParent: string | undefined,
): string[] {
  const args = [workspace, batchKey(leaseId)];
  if (markerParent !== undefined) args.push(markerParent);
  return launcher.argv("workspace", "revalidate", args);
}

export async function workspaceMarkerAction(
  launcher: HelperLauncher,
  action: "pending" | "clear",
  parent: string,
  leaseId: string,
  command: (argv: readonly string[]) => CommandRequest,
  run: (request: CommandRequest) => Promise<CommandResult>,
  timeoutMs: number,
): Promise<boolean> {
  const result = await run({
    ...command(helperArguments(launcher, action, parent, leaseId)),
    timeoutMs,
    outputMaxBytes: 4096,
  });
  if (!result.timedOut && result.code === 0) return false;
  if (!result.timedOut && action === "pending" && result.code === 1) return true;
  throw new SyncUnavailable("could not access Linux workspace publish marker", {
    cause: podmanFailure("Podman workspace publish marker", result),
  });
}

export function checkWorkspaceLease(signal: AbortSignal): void {
  if (signal.aborted) throw new SyncLeaseInvalid();
}

export async function untilWorkspaceAbort<T>(
  signal: AbortSignal,
  work: Promise<T>,
  abortError: () => Error = () => new SyncLeaseInvalid(),
): Promise<T> {
  let abort = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = (): void => {
      reject(abortError());
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([stopped, work]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function settledWithin(work: Promise<unknown>, deadlineMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, deadlineMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function* upload(header: Uint8Array, entries: WorkspaceUpload["install"]): Generator<Uint8Array> {
  yield frameLength(header.length);
  yield* chunks(header);
  for (const { entry, data } of entries) {
    const path = Buffer.from(entry.path);
    yield frameLength(path.length);
    yield* chunks(path);
    yield frameLength(data.byteLength);
    yield* chunks(data);
  }
}

function* chunks(data: Uint8Array): Generator<Uint8Array> {
  for (let offset = 0; offset < data.byteLength; offset += 65536)
    yield data.subarray(offset, offset + 65536);
}

function inputFor(
  data: Generator<Uint8Array>,
  permit: Promise<void>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  let close = (): void => undefined;
  let permitted = false;
  return new ReadableStream({
    start(controller): void {
      close = (): void => {
        controller.close();
      };
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted) close();
    },
    async pull(controller): Promise<void> {
      const item = data.next();
      if (item.done !== true) {
        controller.enqueue(item.value);
        return;
      }
      if (!permitted) {
        await permit;
        if (signal.aborted) return;
        controller.enqueue(Uint8Array.of(publicationPermitByte));
        permitted = true;
      }
      // No further bytes are sent. EOF tells the helper to abandon the batch.
    },
    cancel(): void {
      signal.removeEventListener("abort", close);
    },
  });
}

function captureDiagnostic(stream: ReadableStream<Uint8Array>): {
  diagnostic: () => string;
  stop: () => Promise<void>;
  done: Promise<void>;
} {
  const reader = stream.getReader();
  const data = new Uint8Array(diagnosticCap);
  let size = 0;
  const read = async (): Promise<void> => {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      const prefix = next.value.subarray(0, diagnosticCap - size);
      data.set(prefix, size);
      size += prefix.byteLength;
    }
  };
  return {
    diagnostic: () => new TextDecoder().decode(data.subarray(0, size)).trim(),
    stop: async () => await reader.cancel().catch(() => undefined),
    done: read().catch(() => undefined),
  };
}

function reportExit(code: number, staged: boolean, diagnostic: string, permitted: boolean): void {
  if (
    permitted &&
    ![0, batchExit.reject, batchExit.quota, batchExit.cancelled, batchExit.unavailable].includes(
      code,
    )
  )
    throw new WorkspaceHelperUnproven("workspace helper exited unexpectedly during publication");
  if (code === 0 && staged) return;
  if (code === batchExit.unproven)
    throw new WorkspaceHelperUnproven("workspace marker unavailable during failed removal");
  if (code === batchExit.reject) throw new SyncReject();
  if (code === batchExit.quota) throw new SyncQuota();
  if (code === batchExit.cancelled) throw new SyncLeaseInvalid();
  throw new SyncUnavailable("Linux workspace helper could not complete the batch", {
    cause: diagnostic,
  });
}

async function stopHelper(
  pid: number,
  stopped: Promise<unknown>,
  input: AbortController,
  terminate: AbortController,
): Promise<void> {
  input.abort();
  if (await settledWithin(stopped, eofGraceMs)) return;
  // Podman waits on its unshare child, so exiting the CLI alone is not proof.
  terminate.abort();
  await signalGroup(pid, "SIGTERM", stopped);
  if (await settledWithin(stopped, signalGraceMs)) return;
  await signalGroup(pid, "SIGKILL", stopped);
  if (!(await settledWithin(stopped, signalGraceMs)))
    throw new WorkspaceHelperUnproven("Linux workspace helper exit could not be proven");
}

type HelperSignal = "SIGTERM" | "SIGKILL";
type SendSignal = (pid: number, signal: HelperSignal | 0) => void;

function signalErrorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function groupIsGone(pid: number, sendSignal: SendSignal): boolean {
  try {
    sendSignal(-pid, 0);
    return false;
  } catch (error) {
    return signalErrorCode(error) === "ESRCH";
  }
}

export async function signalGroup(
  pid: number,
  signal: HelperSignal,
  stopped: Promise<unknown>,
  {
    sendSignal = kill,
    platform = process.platform,
  }: { readonly sendSignal?: SendSignal; readonly platform?: NodeJS.Platform } = {},
): Promise<void> {
  try {
    sendSignal(-pid, signal);
  } catch (error) {
    const code = signalErrorCode(error);
    if (code === "ESRCH") return;
    // Darwin can report EPERM for a zombie-only group until the leader is reaped.
    if (
      code === "EPERM" &&
      platform === "darwin" &&
      (await settledWithin(stopped, signalGraceMs)) &&
      groupIsGone(pid, sendSignal)
    )
      return;
    throw new WorkspaceHelperUnproven("could not signal Linux workspace helper group");
  }
}

type ReadyReader = { read(): Promise<{ value?: Uint8Array | undefined }> };

/** A staged batch, and how many of its sourced files share extents with the content store. */
interface Staged {
  readonly reflinked: number;
}

// The helper writes the count in one piece, but a pipe may hand it over in several.
async function placedCount(ready: ReadyReader, first: Uint8Array): Promise<number> {
  const frame = new Uint8Array(stagingPlacedBytes);
  let filled = 0;
  for (let chunk: Uint8Array | undefined = first; chunk !== undefined;) {
    if (filled + chunk.length > frame.length) break;
    frame.set(chunk, filled);
    filled += chunk.length;
    if (filled === frame.length) return new DataView(frame.buffer).getUint32(1);
    chunk = (await ready.read()).value;
  }
  throw new SyncUnavailable("invalid workspace helper readiness frame");
}

async function stagedOrExited(
  ready: ReadyReader,
  exited: Promise<number>,
): Promise<Staged | number> {
  const announced = ready.read().then(async ({ value }) => {
    if (value?.length === 1 && value[0] === stagingReadyByte) return { reflinked: 0 };
    if (value?.[0] === stagingPlacedByte) return { reflinked: await placedCount(ready, value) };
    if (value !== undefined) throw new SyncUnavailable("invalid workspace helper readiness frame");
    return await exited;
  });
  return await Promise.race([announced, exited]);
}

type HelperProcess = Pick<
  Bun.Subprocess<"ignore", "pipe", "pipe">,
  "pid" | "exited" | "stdout" | "stderr"
>;

function spawnWorkspaceHelper(
  request: CommandRequest,
  stdin: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): HelperProcess {
  return Bun.spawn({
    cmd: [...request.argv],
    env: { ...request.env },
    cwd: "/",
    stdin,
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
    signal,
  });
}

function launchHelper(
  request: CommandRequest,
  stdin: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): HelperProcess {
  try {
    return helperTimingsActive()
      ? timedHelperSpawn(request.argv, () => spawnWorkspaceHelper(request, stdin, signal))
      : spawnWorkspaceHelper(request, stdin, signal);
  } catch (error) {
    throw new SyncUnavailable("could not start Linux workspace helper", { cause: error });
  }
}

// Called only once the helper has exited cleanly: until then it has not proved that it applied
// what it staged.
function reportPlaced(batch: WorkspaceUpload, staged: Staged | undefined): void {
  if (staged !== undefined) batch.placed?.(staged.reflinked);
}

export async function runWorkspaceHelper(
  request: CommandRequest & { readonly timeoutMs: number },
  batch: WorkspaceUpload,
  managedViews: readonly string[],
  signal: AbortSignal,
  prepare: PrepareWorkspacePublication | undefined,
): Promise<Awaited<ReturnType<PrepareWorkspacePublication>> | undefined> {
  checkWorkspaceLease(signal);
  const header = new TextEncoder().encode(
    JSON.stringify({
      remove: batch.remove,
      install: batch.install.map(({ entry }) => entry),
      bytes: batch.bytes,
      managedViews,
    }),
  );
  if (header.length > maxHeaderBytes) throw new SyncQuota();
  const eof = new AbortController();
  const terminate = new AbortController();
  const staging = new AbortController();
  const permit = Promise.withResolvers<undefined>();
  const started = systemClock.now();
  const child = launchHelper(
    request,
    inputFor(upload(header, batch.install), permit.promise, eof.signal),
    terminate.signal,
  );
  const ready = child.stdout.getReader();
  const stderr = captureDiagnostic(child.stderr);
  const stopDeadline = scheduleDeadline(systemClock, started, request.timeoutMs, () => {
    staging.abort();
  });
  let transaction: Awaited<ReturnType<PrepareWorkspacePublication>> | undefined;
  let permitted = false;
  let exited = false;
  try {
    const beforePublish = AbortSignal.any([signal, staging.signal]);
    const outcome = await untilWorkspaceAbort(
      beforePublish,
      stagedOrExited(ready, child.exited),
      () =>
        signal.aborted
          ? new SyncLeaseInvalid()
          : new SyncUnavailable("Linux workspace upload or staging timed out"),
    );
    stopDeadline();
    const staged = typeof outcome === "number" ? undefined : outcome;
    if (staged !== undefined) {
      transaction =
        prepare === undefined ? undefined : await untilWorkspaceAbort(signal, prepare(signal));
      checkWorkspaceLease(signal);
      const admit = (): boolean => transaction?.admit() !== false;
      if (!admit()) throw new SyncLeaseInvalid();
      permitted = true;
      permit.resolve(undefined);
    }
    const code =
      typeof outcome === "number" ? outcome : await untilWorkspaceAbort(signal, child.exited);
    exited = true;
    await settledWithin(stderr.done, 50);
    checkWorkspaceLease(signal);
    reportExit(code, staged !== undefined, stderr.diagnostic(), permitted);
    reportPlaced(batch, staged);
    return transaction;
  } catch (error) {
    await stopHelper(child.pid, Promise.all([child.exited, stderr.done]), eof, terminate);
    if (permitted && !exited)
      throw new WorkspaceHelperUnproven("workspace helper stopped during publication", {
        cause: error,
      });
    checkWorkspaceLease(signal);
    throw error;
  } finally {
    stopDeadline();
    eof.abort();
    permit.resolve(undefined);
    void ready.cancel().catch(() => undefined);
    void stderr.stop();
  }
}
