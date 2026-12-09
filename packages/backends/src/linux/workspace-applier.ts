import type { PrepareWorkspacePublication, WorkspaceApplier } from "@cell/executor";

import { SyncLeaseInvalid, SyncUnavailable } from "@cell/executor";
import { dirname } from "node:path";

import type { CommandRequest, CommandResult } from "./process.js";

import { podmanFailure } from "./process.js";
import { safeLeaseName } from "./validation.js";
import {
  checkWorkspaceLease,
  helperArguments,
  runWorkspaceHelper,
  settledWithin,
  untilWorkspaceAbort,
  WorkspaceHelperUnproven,
  workspaceMarkerAction,
} from "./workspace-helper-process.js";
import {
  type RemainingStorage,
  type WorkspaceUpload,
  workspaceUpload,
} from "./workspace-protocol.js";

const unlimited = Number.MAX_SAFE_INTEGER;
// Both Podman pause transitions have 2 s management bounds, plus helper shutdown.
const cancellationBoundMs = 6_000;
const pauseTimeoutMs = 2_000;

interface ActiveBatch {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

export class WorkspaceBatchGate {
  private readonly batches = new Map<string, ActiveBatch>();
  private readonly handles = new Map<string, symbol>();

  registerLease(leaseId: string): () => void {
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

  async cancel(leaseId: string): Promise<boolean> {
    const batch = this.batches.get(leaseId);
    if (batch === undefined) return true;
    batch.controller.abort();
    return await settledWithin(batch.done, cancellationBoundMs);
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
      checkWorkspaceLease(active);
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
  batch: WorkspaceUpload,
  signal: AbortSignal | undefined,
  commit?: (signal: AbortSignal) => Promise<void>,
  prepare?: PrepareWorkspacePublication,
) => Promise<void>;

interface WorkspaceLeaseControls {
  readonly leaseId: string;
  readonly workspace: string;
  readonly gate: WorkspaceBatchGate;
  readonly assertAvailable: () => void;
  readonly retire: () => void;
  readonly command: (argv: readonly string[]) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
  readonly timeoutMs: number;
}

async function changePause(
  { leaseId, command, run, retire }: WorkspaceLeaseControls,
  action: "pause" | "unpause",
): Promise<void> {
  try {
    const result = await run({
      ...command([action, safeLeaseName(leaseId)]),
      timeoutMs: pauseTimeoutMs,
      outputMaxBytes: 4096,
    });
    if (result.code === 0 && !result.timedOut) return;
    throw podmanFailure(`Podman ${action}`, result);
  } catch (error) {
    if (action === "unpause") retire();
    throw new SyncUnavailable(`could not ${action} workspace lease`, { cause: error });
  }
}

export function isolatedBatch(controls: WorkspaceLeaseControls): IsolatedBatch {
  const { leaseId, gate } = controls;
  return async (batch, signal, commit, prepare): Promise<void> => {
    controls.assertAvailable();
    const changes = batch.remove.length !== 0 || batch.install.length !== 0;
    if (!changes && commit === undefined) return;
    await gate.apply(leaseId, signal, async (active) => {
      await pausedBatch(controls, batch, changes, active, commit, prepare);
    });
  };
}

async function pausedBatch(
  controls: WorkspaceLeaseControls,
  batch: WorkspaceUpload,
  changes: boolean,
  signal: AbortSignal,
  commit: ((signal: AbortSignal) => Promise<void>) | undefined,
  prepare: PrepareWorkspacePublication | undefined,
): Promise<void> {
  const { leaseId, workspace, command, timeoutMs } = controls;
  let unfinished = false;
  const guarded: PrepareWorkspacePublication | undefined =
    prepare === undefined
      ? undefined
      : async (active) => {
          const admit = await prepare(active);
          return (): boolean => {
            unfinished = admit();
            return unfinished;
          };
        };
  await whilePaused(
    (action) => changePause(controls, action),
    async () => {
      if (changes || guarded !== undefined) {
        const action = guarded === undefined ? "apply" : "publish";
        const request = command(helperArguments(action, workspace, leaseId));
        await runWorkspaceHelper({ ...request, timeoutMs }, batch, signal, guarded);
      }
      checkWorkspaceLease(signal);
      if (commit !== undefined) await untilWorkspaceAbort(signal, commit(signal));
      if (guarded !== undefined)
        await workspaceMarkerAction("clear", dirname(workspace), leaseId, command, controls.run);
      unfinished = false;
      checkWorkspaceLease(signal);
    },
    () => !unfinished,
  ).catch((error: unknown) => {
    if (unfinished || error instanceof WorkspaceHelperUnproven) controls.retire();
    throw error;
  });
}

export function workspaceApplier(
  apply: IsolatedBatch,
  remaining: RemainingStorage = () => ({ bytes: unlimited, entries: unlimited }),
): WorkspaceApplier {
  return {
    removeEntries: async (paths, signal): Promise<void> => {
      await apply(workspaceUpload(paths, [], remaining), signal);
    },
    installEntries: async (entries, signal): Promise<void> => {
      await apply(workspaceUpload([], entries, remaining), signal);
    },
    applyBatch: async (paths, entries, signal, commit, prepare): Promise<void> => {
      await apply(workspaceUpload(paths, entries, remaining), signal, commit, prepare);
    },
  };
}

async function whilePaused(
  toggle: (action: "pause" | "unpause") => Promise<void>,
  apply: () => Promise<void>,
  canResume: () => boolean,
): Promise<void> {
  await toggle("pause");
  try {
    await apply();
  } catch (error) {
    // Never let a sandbox writer see incomplete publication or race an unproven worker.
    if (canResume() && !(error instanceof WorkspaceHelperUnproven))
      await toggle("unpause").catch(() => undefined);
    throw error;
  }
  await toggle("unpause");
}
