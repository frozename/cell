import {
  type ArchiveEntry,
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  type WorkspaceApplier,
} from "@cell/executor";
import { fileURLToPath } from "node:url";

import type { CommandRequest } from "./process.js";

import {
  batchExit,
  installationBatch,
  type RemainingStorage,
  removalBatch,
  type WorkspaceBatch,
} from "./workspace-protocol.js";

const helper = fileURLToPath(new URL("./workspace-helper.ts", import.meta.url));
const max = Number.MAX_SAFE_INTEGER;

interface ActiveBatch {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

export class WorkspaceActivity {
  private readonly batches = new Map<string, ActiveBatch>();
  private readonly handles = new Map<string, symbol>();

  bind(leaseId: string): () => void {
    const handle = Symbol();
    this.handles.set(leaseId, handle);
    return (): void => {
      if (this.handles.get(leaseId) !== handle) throw new SyncLeaseInvalid();
    };
  }

  forget(leaseId: string): void {
    this.handles.delete(leaseId);
  }

  assertIdle(leaseId: string): void {
    if (this.batches.has(leaseId))
      throw new SyncUnavailable("workspace synchronization is in progress");
  }

  async cancel(leaseId: string): Promise<void> {
    const batch = this.batches.get(leaseId);
    batch?.controller.abort();
    await batch?.done.catch(() => undefined);
  }

  async apply(
    leaseId: string,
    signal: AbortSignal | undefined,
    run: (active: AbortSignal) => Promise<void>,
  ): Promise<void> {
    this.assertIdle(leaseId);
    const controller = new AbortController();
    const active =
      signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
    const done = Promise.resolve().then(async () => {
      if (active.aborted) throw new SyncLeaseInvalid();
      await run(active);
    });
    this.batches.set(leaseId, { controller, done });
    try {
      await done;
    } finally {
      this.batches.delete(leaseId);
    }
  }
}

type IsolatedBatch = (
  batch: WorkspaceBatch,
  data: readonly ArchiveEntry[],
  signal?: AbortSignal,
) => Promise<void>;

export function workspaceApplier(
  apply: IsolatedBatch,
  remaining: RemainingStorage = () => ({ bytes: max, entries: max }),
): WorkspaceApplier {
  return {
    removeEntries: async (paths, signal): Promise<void> => {
      await apply(removalBatch(paths), [], signal);
    },
    installEntries: async (entries, signal): Promise<void> => {
      await apply(installationBatch(entries, remaining), entries, signal);
    },
  };
}

function inputFor(
  batch: WorkspaceBatch,
  entries: readonly ArchiveEntry[],
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const payload = [
    new TextEncoder().encode(JSON.stringify(batch) + "\n"),
    ...entries.map(({ data }) => data).filter((data) => data.byteLength > 0),
    Uint8Array.of(1),
  ];
  let index = 0;
  let offset = 0;
  let onAbort: (() => void) | undefined;
  let finishPull: (() => void) | undefined;
  return new ReadableStream({
    pull(controller): void | Promise<void> {
      if (signal.aborted) {
        controller.close();
        return;
      }
      const item = payload[index];
      if (item !== undefined) {
        const next = Math.min(offset + 65536, item.byteLength);
        if (next > offset) controller.enqueue(item.subarray(offset, next));
        offset = next;
        if (offset === item.byteLength) {
          index += 1;
          offset = 0;
        }
        return;
      }
      // EOF is the cancellation message. Keep the pipe open through publication.
      return new Promise<void>((resolve) => {
        finishPull = resolve;
        onAbort = (): void => {
          controller.close();
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    cancel(): void {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      finishPull?.();
    },
  });
}

export function helperArguments(path: string): string[] {
  const bun = Bun.argv[0];
  if (bun === undefined) throw new SyncUnavailable("workspace helper runtime unavailable");
  return ["unshare", "--", bun, "--no-env-file", helper, path];
}

function checkLease(signal: AbortSignal): void {
  if (signal.aborted) throw new SyncLeaseInvalid();
}

export async function runWorkspaceHelper(
  request: CommandRequest,
  batch: WorkspaceBatch,
  entries: readonly ArchiveEntry[],
  signal: AbortSignal,
): Promise<void> {
  checkLease(signal);
  const finished = new AbortController();
  const inputSignal = AbortSignal.any([signal, finished.signal, AbortSignal.timeout(30_000)]);
  const child = Bun.spawn({
    cmd: [...request.argv],
    env: { ...request.env },
    cwd: "/",
    stdin: inputFor(batch, entries, inputSignal),
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const code = await child.exited;
    checkLease(signal);
    if (code === 0) return;
    if (code === batchExit.reject) throw new SyncReject();
    if (code === batchExit.quota) throw new SyncQuota();
    throw new SyncUnavailable("Linux workspace helper could not complete the batch");
  } finally {
    finished.abort();
  }
}

export async function whilePaused(
  toggle: (action: "pause" | "unpause") => Promise<void>,
  apply: () => Promise<void>,
): Promise<void> {
  await toggle("pause");
  try {
    await apply();
  } finally {
    await toggle("unpause");
  }
}
