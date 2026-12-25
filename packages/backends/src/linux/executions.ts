import type { SandboxKind } from "@cell/contract";
import type { ExecSignal, IsolationChild, IsolationSpawnOptions } from "@cell/executor";

import { needsWholeUnit, WorkspaceQuotaBreach } from "@cell/executor";
import { Buffer } from "node:buffer";

import type { ContainerLifecycle } from "./container.js";
import type { LeaseDiskBudget } from "./disk-quota.js";
import type { InvocationBoundary } from "./invocation-boundary.js";
import type { LeafTimings } from "./leaf-timings.js";
import type { SpawnInArgs } from "./types.js";
import type { WorkspaceBatchGate } from "./workspace-applier.js";

import { execEnvPath, removeExecEnvFile, writeExecEnvFile } from "./exec-env-file.js";
import { execCommand, type ExecutionArgs } from "./execution.js";
import { cancelPending, type InvocationState, MAX_LEASE_INVOCATIONS } from "./invocation-state.js";
import {
  type CommandRequest,
  type CommandResult,
  type StreamCommandRequest,
  type StreamingCommandResult,
  streamPodmanProcess,
} from "./process.js";
import { INVOCATION_RECOVERY_BUDGET_MS } from "./unit-restart.js";
import { assertValidExecId, safeLeaseName } from "./validation.js";

type LaunchControls = Pick<
  StreamCommandRequest,
  | "cleanupBudgetMs"
  | "signal"
  | "afterExit"
  | "onHostDrainBound"
  | "onBackendDeadline"
  | "outputMaxBytes"
  | "timeoutMs"
>;
type Input = NonNullable<StreamCommandRequest["stdin"]>;

interface PreparedExecution<T extends Input> {
  readonly request: Omit<StreamCommandRequest, "stdin"> & { readonly stdin?: T };
  readonly invocation: InvocationState;
  readonly envFile: string | undefined;
}

interface ExecutionDependencies {
  readonly invocationBoundary: InvocationBoundary;
  readonly lifecycle: ContainerLifecycle;
  readonly invocations: Map<string, Map<string, InvocationState>>;
  readonly gate: WorkspaceBatchGate;
  readonly root: string;
  readonly execEnvDir: string;
  readonly childEnvironment: Readonly<Record<string, string>>;
  readonly envAllowlist: ReadonlySet<string>;
  /** Launch gated payloads so the signal verb can target their process group. */
  readonly signallable: boolean;
  /** Undefined unless leaf timing is opted into; see `leafTimingsFromEnv`. */
  readonly leafTimings: LeafTimings | undefined;
  readonly base: (argv: readonly string[]) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
  readonly workspaceQuotaBreached: (
    leaseId: string,
    budget: LeaseDiskBudget | undefined,
    code: number,
  ) => Promise<boolean>;
}

// Leave the executor time to fire its deadline before the backend backstop can fire.
const BACKEND_BACKSTOP_GRACE_MS = 1_000;

export class LinuxExecutions {
  private readonly deps: ExecutionDependencies;

  constructor(deps: ExecutionDependencies) {
    this.deps = deps;
  }

  async spawnIn(
    args: SpawnInArgs,
    diskBudget: LeaseDiskBudget | undefined,
  ): Promise<CommandResult> {
    const { request, invocation, envFile } = await this.prepareExecution(args, (state) =>
      this.directProcessControls(args, state),
    );
    try {
      this.launch(args.leaseId, invocation, args.signal);
      const result = await this.deps.run(this.placementControls(args, invocation, request));
      await this.directPlacement(invocation);
      const metered = await this.metered(invocation, result);
      await this.collectExit(invocation, result.timedOut, result.code, args.signal);
      await this.checkQuota(args.leaseId, invocation, diskBudget, result.code);
      return metered;
    } catch (error) {
      return await this.handleDirectFailure(error, args, invocation);
    } finally {
      await removeExecEnvFile(this.deps.root, envFile);
    }
  }

  async spawnInStream(args: ExecutionArgs): Promise<StreamingCommandResult> {
    const { request, invocation, envFile } = await this.prepareExecution(args, (state) =>
      this.directProcessControls(args, state),
    );
    try {
      this.launch(args.leaseId, invocation, args.signal);
      const result = this.launchStream(args, invocation, request, () =>
        this.directPlacement(invocation),
      );
      return {
        ...result,
        exited: result.exited.catch(async (error: unknown): Promise<never> => {
          return await this.handleDirectFailure(error, args, invocation);
        }),
      };
    } catch (error) {
      try {
        return await this.handleDirectFailure(error, args, invocation);
      } finally {
        await removeExecEnvFile(this.deps.root, envFile);
      }
    }
  }

  async spawnLease(
    leaseId: string,
    generation: symbol,
    options: IsolationSpawnOptions,
    assertOpen: () => void,
    diskBudget: LeaseDiskBudget | undefined,
  ): Promise<IsolationChild> {
    assertOpen();
    const args = { ...options, leaseId };
    const { request, invocation, envFile } = await this.prepareExecution(
      args,
      (state) => ({
        // The executor applies one cap across the two lease streams.
        outputMaxBytes: Number.POSITIVE_INFINITY,
        timeoutMs: args.limits.timeoutS * 1000 + BACKEND_BACKSTOP_GRACE_MS,
        ...recoveryBudget(state),
        onBackendDeadline: async (): Promise<void> => {
          console.error("Podman lease backstop fired before executor exit was observed (rc 124)");
          if (!args.signal.aborted) await this.stopExecution(leaseId, args.execId, state);
        },
      }),
      generation,
    );
    try {
      assertOpen();
      // The executor proves the stop itself, independently of the Podman client.
      if (args.signal.aborted) throw new Error("invocation cancelled before launch");
      this.launch(leaseId, invocation, args.signal);
      const { stdout, stderr, exited } = this.launchStream(args, invocation, request, async () => {
        await invocation.placement?.finished;
      });
      return {
        stdout,
        stderr,
        exited: exited.then(async ({ rc, cpuS, peakRssKiB }) => {
          await this.checkQuota(leaseId, invocation, diskBudget, rc);
          return { rc, cpuS, peakRssKiB };
        }),
      };
    } catch (error) {
      this.failInvocation(leaseId, args.execId, invocation);
      await removeExecEnvFile(this.deps.root, envFile);
      throw error;
    }
  }

  private async checkQuota(
    leaseId: string,
    invocation: InvocationState,
    budget: LeaseDiskBudget | undefined,
    code: number,
  ): Promise<void> {
    // Whole-unit cleanup may have compacted the invocation before its result is collected.
    if (
      this.deps.lifecycle.isCurrentGeneration(leaseId, invocation.generation) &&
      (await this.deps.workspaceQuotaBreached(leaseId, budget, code)) &&
      this.deps.lifecycle.isCurrentGeneration(leaseId, invocation.generation)
    )
      throw new WorkspaceQuotaBreach();
  }

  private directProcessControls(args: ExecutionArgs, invocation: InvocationState): LaunchControls {
    const stop = (): Promise<void> => this.stopExecution(args.leaseId, args.execId, invocation);
    return {
      outputMaxBytes: args.limits.outputMaxBytes,
      timeoutMs: args.limits.timeoutS * 1000,
      signal: args.signal,
      ...recoveryBudget(invocation),
      afterExit: async (): Promise<void> => {
        if (args.signal.aborted || needsWholeUnit(invocation.kind)) await stop();
        else {
          // The child can exit just after passing the gate, before host verification finishes.
          await invocation.placement?.finished?.catch(stop);
        }
      },
      onHostDrainBound: stop,
      onBackendDeadline: stop,
    };
  }

  private async prepareExecution<T extends Input>(
    args: ExecutionArgs<T>,
    controls: (invocation: InvocationState) => LaunchControls,
    expectedGeneration?: symbol,
  ): Promise<PreparedExecution<T>> {
    const { leaseId, execId } = args;
    const container = safeLeaseName(leaseId);
    const { lifecycle, gate, invocations, root, execEnvDir, childEnvironment, envAllowlist } =
      this.deps;
    gate.assertIdle(leaseId);
    assertValidExecId(execId);
    const scope = lifecycle.assertExecutionOpen(leaseId, expectedGeneration);
    assertExecInputSize(args);
    // Keep the validated environment stable across the asynchronous scratch proof.
    const env = { ...args.env };
    const envFilePath = execEnvPath(execEnvDir);
    const command = execCommand(
      { ...args, env },
      container,
      childEnvironment,
      envAllowlist,
      envFilePath,
      lifecycle.usesInvocationGate(scope.kind),
      this.deps.signallable,
    );
    const entries = invocations.get(leaseId) ?? new Map<string, InvocationState>();
    if (entries.has(execId)) throw new Error("duplicate exec id");
    this.sweep(leaseId, entries);
    if (entries.size >= MAX_LEASE_INVOCATIONS) throw new Error("lease invocation limit reached");
    const { leafName, ...commandRequest } = command;
    const invocation: InvocationState = {
      ...scope,
      state: "pending",
      wasLaunched: false,
      ...(leafName === ""
        ? {}
        : {
            placement: {
              leafName,
              cancellation: new AbortController(),
              verified: false,
              timer: this.deps.leafTimings?.begin(),
            },
          }),
    };
    entries.set(execId, invocation);
    invocations.set(leaseId, entries);
    let envFile: string | undefined;
    // Register before waiting on scratch so lease teardown can cancel the pending launch.
    try {
      await lifecycle.assertScratchProven(leaseId);
      const assertPending = (): void => {
        this.assertPending(leaseId, invocation);
      };
      assertPending();
      if (Object.keys(env).length > 0) {
        await writeExecEnvFile(root, execEnvDir, envFilePath, env, assertPending);
        envFile = envFilePath;
      }
    } catch (error) {
      cancelPending(entries, execId, invocation);
      throw error;
    }
    return {
      invocation,
      envFile,
      request: {
        ...commandRequest,
        argv: this.deps.base(command.argv).argv,
        ...controls(invocation),
        ...(args.stdin === null ? {} : { stdin: args.stdin }),
        onExit: (): void => {
          invocation.state = "exited";
          void removeExecEnvFile(root, envFile);
        },
      },
    };
  }

  private placementControls<T extends StreamCommandRequest>(
    args: ExecutionArgs,
    invocation: InvocationState,
    request: T,
  ): T {
    const { placement } = invocation;
    const client = new AbortController();
    const signal =
      request.signal === undefined
        ? client.signal
        : AbortSignal.any([request.signal, client.signal]);
    return {
      ...request,
      escalateKill: true,
      ...(needsWholeUnit(invocation.kind) ? {} : { signal }),
      trackExit: (clientExit, clientPid): void => {
        invocation.wasLaunched = true;
        invocation.clientExit = clientExit;
        if (!needsWholeUnit(invocation.kind)) invocation.client = client;
        if (placement === undefined) return;
        const assertCurrent = (): void => {
          if (!this.ownsInvocation(args.leaseId, args.execId, invocation))
            throw new Error("invocation lease is closed");
        };
        const ready = this.deps.invocationBoundary.place({
          container: safeLeaseName(args.leaseId),
          placement,
          clientExit,
          clientPid,
          signal: args.signal,
          assertCurrent,
        });
        void ready.catch(() => {
          client.abort();
        });
      },
    };
  }

  private launchStream(
    args: ExecutionArgs,
    invocation: InvocationState,
    request: StreamCommandRequest,
    placed: () => Promise<void>,
  ): StreamingCommandResult {
    const stream = streamPodmanProcess(this.placementControls(args, invocation, request));
    return {
      ...stream,
      exited: stream.exited.then(async (result) => {
        await placed();
        const metered = await this.metered(invocation, result);
        await this.collectExit(invocation, result.timedOut, result.rc, args.signal);
        return metered;
      }),
    };
  }

  /**
   * A gated invocation's CPU comes from its own cgroup, read before its leaf is reclaimed, and so
   * does its memory peak where the backend's memory peak option is on. Every other reading is the
   * wrapper's, which covers the whole unit and which sandboxed code can forge: both figures of an
   * ungated invocation, and by default the memory peak of a gated one.
   */
  private async metered<T extends { readonly cpuS: number; readonly peakRssKiB: number }>(
    invocation: InvocationState,
    result: T,
  ): Promise<T> {
    const { placement } = invocation;
    if (placement === undefined) return result;
    return { ...result, ...(await this.deps.invocationBoundary.usage(placement)) };
  }

  /**
   * A direct exec's exit cleanup stops a failed or aborted placement before the result returns,
   * restarting the unit when no placed leaf can be stopped, and an unproven stop fails the exec
   * there. A placement that failed after the caller aborted is therefore no failure of the exec's
   * own: the interrupted result stands, as it does for an abort that lands after placement. One
   * that failed first, from a failed inspect, a killed client or a unit restart, still fails the
   * exec when the caller aborts later.
   */
  private async directPlacement(invocation: InvocationState): Promise<void> {
    try {
      await invocation.placement?.finished;
    } catch (error) {
      if (invocation.placement?.failedAfterAbort !== true) throw error;
    }
  }

  private async collectExit(
    invocation: InvocationState,
    timedOut: boolean,
    code: number,
    signal: AbortSignal,
  ): Promise<void> {
    invocation.state = "exited";
    // Podman reserves 125–127 for exec failures; signal-style statuses are ambiguous.
    // Neither an interrupted client nor an unconfirmed result releases the workspace gate.
    if (timedOut || signal.aborted || code < 0 || code >= 125) {
      await this.reclaimEmpty(invocation);
      return;
    }
    delete invocation.client;
    delete invocation.clientExit;
    invocation.collected = true;
    await this.reclaimEmpty(invocation);
  }

  async reclaimEmpty(invocation: InvocationState): Promise<void> {
    const { placement } = invocation;
    if (placement?.leaf === undefined) return;
    await this.deps.invocationBoundary.reclaimEmpty(placement);
  }

  private readonly sweeps = new Map<string, Promise<void>>();

  private sweep(leaseId: string, entries: Map<string, InvocationState>): void {
    if (this.sweeps.has(leaseId)) return;
    const sweeping = this.sweepCollected(leaseId, entries).finally(() => {
      this.sweeps.delete(leaseId);
    });
    this.sweeps.set(leaseId, sweeping);
  }

  private async sweepCollected(
    leaseId: string,
    entries: Map<string, InvocationState>,
  ): Promise<void> {
    for (const invocation of [...entries.values()]) {
      if (this.deps.invocations.get(leaseId) !== entries) return;
      if (invocation.collected === true && invocation.placement?.leaf !== undefined)
        await this.reclaimEmpty(invocation);
    }
  }

  private launch(leaseId: string, invocation: InvocationState, signal: AbortSignal): void {
    this.assertPending(leaseId, invocation);
    // Every kind, not only the gated ones: an aborted whole-unit exec would otherwise reach the
    // Podman client and reject with its AbortError, so callers could not match one error.
    if (signal.aborted) throw new Error("invocation cancelled before launch");
    invocation.state = "launched";
  }

  private assertPending(leaseId: string, invocation: InvocationState): void {
    if (invocation.state !== "pending") throw new Error("invocation cancelled before launch");
    this.deps.lifecycle.assertExecutionOpen(leaseId, invocation.generation);
    this.deps.gate.assertIdle(leaseId);
  }

  private failInvocation(leaseId: string, execId: string, invocation: InvocationState): void {
    cancelPending(this.deps.invocations.get(leaseId), execId, invocation);
    if (invocation.state !== "launched") return;
    invocation.state = "exited";
    const entries = this.deps.invocations.get(leaseId);
    if (!invocation.wasLaunched && entries?.get(execId) === invocation) entries.delete(execId);
  }

  private async handleDirectFailure(
    error: unknown,
    args: ExecutionArgs,
    invocation: InvocationState,
  ): Promise<never> {
    const { state } = invocation;
    this.failInvocation(args.leaseId, args.execId, invocation);
    if (state === "pending" || state === "cancelled") throw error;
    const { lifecycle } = this.deps;
    if (!this.ownsInvocation(args.leaseId, args.execId, invocation)) throw error;
    if (error instanceof Error && error.message.startsWith("slot must be retired:")) {
      lifecycle.retireExecutionLease(args.leaseId);
      throw error;
    }
    if (
      !lifecycle.isRetired(args.leaseId) &&
      (needsWholeUnit(invocation.kind) || args.signal.aborted)
    )
      await this.stopExecution(args.leaseId, args.execId, invocation);
    throw error;
  }

  /**
   * Signals only the launched, not yet exited invocation registered under this ID in the lease's
   * current unit; a finished, cancelled or unknown one, or one of another generation, is false.
   */
  async signalExecution(
    leaseId: string,
    execId: string,
    sig: ExecSignal,
    generation?: symbol,
  ): Promise<boolean> {
    const invocation = this.deps.invocations.get(leaseId)?.get(execId);
    if (
      invocation?.placement === undefined ||
      invocation.state !== "launched" ||
      (generation !== undefined && invocation.generation !== generation) ||
      !this.ownsInvocation(leaseId, execId, invocation)
    )
      return false;
    return await this.deps.invocationBoundary.signal(invocation.placement, sig);
  }

  knowsExec(leaseId: string, generation: symbol, execId: string): boolean {
    return this.deps.invocations.get(leaseId)?.get(execId)?.generation === generation;
  }

  async stopLease(
    leaseId: string,
    generation: symbol,
    kind: SandboxKind,
    execId: string | undefined,
    release: () => Promise<void>,
  ): Promise<void> {
    if (!this.deps.lifecycle.isCurrentGeneration(leaseId, generation)) return;
    if (execId === undefined) {
      if (needsWholeUnit(kind))
        await this.reap(leaseId, () =>
          this.deps.lifecycle.isCurrentGeneration(leaseId, generation),
        );
      else await release();
      return;
    }
    const invocation = this.deps.invocations.get(leaseId)?.get(execId);
    if (invocation?.generation === generation)
      await this.stopExecution(leaseId, execId, invocation);
  }

  private async stopExecution(
    leaseId: string,
    execId: string,
    invocation: InvocationState,
  ): Promise<void> {
    const stillCurrent = (): boolean => this.ownsInvocation(leaseId, execId, invocation);
    if (!stillCurrent()) return;
    if (needsWholeUnit(invocation.kind)) await this.reap(leaseId, stillCurrent);
    else await this.deps.lifecycle.stopInvocation(leaseId, execId);
  }

  private ownsInvocation(leaseId: string, execId: string, invocation: InvocationState): boolean {
    return (
      this.deps.invocations.get(leaseId)?.get(execId) === invocation &&
      this.deps.lifecycle.isCurrentGeneration(leaseId, invocation.generation)
    );
  }

  private async reap(leaseId: string, stillCurrent: () => boolean): Promise<void> {
    const { lifecycle } = this.deps;
    await lifecycle.provenCleanup(leaseId, () => lifecycle.reap(leaseId, stillCurrent));
  }
}

function recoveryBudget(invocation: InvocationState): Pick<LaunchControls, "cleanupBudgetMs"> {
  return needsWholeUnit(invocation.kind) ? {} : { cleanupBudgetMs: INVOCATION_RECOVERY_BUDGET_MS };
}

// Bound direct input without lowering the node's 16 MiB request-line budget for bytes.
const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_INPUT_ENTRIES = 65_536;

function assertExecInputSize({ argv, env, stdin }: ExecutionArgs): void {
  if (argv.length > MAX_INPUT_ENTRIES) throw new Error("exec argv count exceeds 65536");
  let bytes = 0;
  for (const arg of argv) {
    bytes += Buffer.byteLength(arg) + 1;
    if (bytes > MAX_INPUT_BYTES) throw new Error("exec argv bytes exceed 16 MiB");
  }
  assertEnvSize(env);
  if (stdin instanceof Uint8Array && stdin.byteLength > MAX_INPUT_BYTES)
    throw new Error("exec stdin bytes exceed 16 MiB");
}

function assertEnvSize(env: Readonly<Record<string, string>>): void {
  let count = 0;
  let bytes = 0;
  for (const key in env) {
    if (!Object.hasOwn(env, key)) continue;
    count += 1;
    if (count > MAX_INPUT_ENTRIES) throw new Error("exec environment count exceeds 65536");
    const value = env[key];
    if (value === undefined) continue;
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value) + 2;
    if (bytes > MAX_INPUT_BYTES) throw new Error("exec environment bytes exceed 16 MiB");
  }
}
