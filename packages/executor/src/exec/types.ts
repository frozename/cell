import type {
  DataPlaneError,
  ExecPhase,
  ExecRequest,
  Resources,
  SandboxKind,
  SignalRequest,
  StreamResult,
} from "@cell/contract";

import type { DependencyPreparer } from "../prepare/types.js";
import type { WorkspaceApplier } from "../workspace/sync.js";

export interface WorkspaceStorageBudget {
  readonly bytes: number;
  readonly entries: number;
}

export interface IsolationLeaseOptions {
  readonly leaseId: string;
  /** Existing directory prepared for this lease. Linux requires workspaces/<leaseId>; a reused tree is first renamed to workspaces/<leaseId>. */
  readonly workspaceRoot: string;
  /** Optional node storage budget, queried anew before each installation. */
  readonly workspaceStorageRemaining?: () => WorkspaceStorageBudget;
  /** Requested allowlisted image. When omitted, an image backend requires a unique allowlist entry. */
  readonly image?: string;
  readonly kind: SandboxKind;
  readonly limits: Readonly<Resources>;
  /**
   * Durable fence committed synchronously before dependency exposure replaces the unit.
   * Throwing aborts the replacement before the old unit is detached.
   */
  readonly beforeUnitReplacement?: () => void;
}

export interface IsolationSpawnOptions {
  readonly execId: string;
  readonly argv: readonly [string, ...string[]];
  /** Resolve this workspace-relative path inside isolation, or with a confined root handle. */
  readonly cwd: string;
  /** The complete allowed child environment, not an overlay on the host environment. */
  readonly env: Readonly<Record<string, string>>;
  /** Copy these bytes to the child and close its stdin on EOF without signalling it. */
  readonly stdin: ReadableStream<Uint8Array>;
  /** The executor enforces the deadline and output cap. Backend timeout handling is only a backstop. */
  readonly limits: Readonly<Resources>;
  /** An aborted launch must not leave a process running, including if spawn is still pending. */
  readonly signal: AbortSignal;
}

/** A signal a client may send to a live invocation through the signal verb. */
export type ExecSignal = SignalRequest["args"]["sig"];

export type IsolationExit = Readonly<Pick<StreamResult, "rc" | "cpuS" | "peakRssKiB">>;

export interface IsolationChild {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /** Resolve on foreground exit, independently of pipe EOF. Encode signal exits as 128 + signal. */
  readonly exited: Promise<IsolationExit>;
}

/** One checked entry of an imported Git tree. Paths are workspace-relative. */
export type GitImportEntry =
  | { readonly path: string; readonly type: "directory" }
  | {
      readonly path: string;
      readonly type: "file";
      readonly mode: number;
      readonly data: Uint8Array;
    }
  | { readonly path: string; readonly type: "symlink"; readonly link: string };

/**
 * A refusal names its reason as a short lowercase code the client may see; `unavailable` means
 * the importer itself could not run, not that the bundle failed policy.
 */
export type GitImportOutcome =
  | { readonly ok: true; readonly head: string; readonly entries: readonly GitImportEntry[] }
  | { readonly ok: false; readonly reason: string };

export interface IsolationUnit {
  readonly dependencies?: DependencyPreparer;
  readonly workspaceApplier?: WorkspaceApplier;
  /**
   * Checks an untrusted `git-in` bundle in the backend's hardened importer and returns the head
   * commit's tree, without touching the workspace. A unit without a hardened importer omits it,
   * and the node then leaves git-in unimplemented for its lease. `signal` aborts when the lease
   * ends; the importer then stops its work and reports `unavailable`. `inUse` settles once the
   * caller no longer uses the returned entries, whatever became of them; an importer that bounds
   * the trees held at once counts this one until then. Without it, the caller's use ends at return.
   */
  gitImport?(
    head: string,
    body: Uint8Array,
    signal?: AbortSignal,
    inUse?: Promise<void>,
  ): Promise<GitImportOutcome>;
  spawn(options: IsolationSpawnOptions): Promise<IsolationChild>;
  /**
   * Kill the registered invocation with the given ID, or stop the whole unit when no ID is given.
   * Check and build reap the whole unit even for a targeted kill. Unknown IDs are a no-op.
   * Resolve only when the target is stopped, without waiting for inherited pipe EOF.
   */
  kill(execId?: string): Promise<void>;
  /**
   * Deliver `sig` once to the live process group of the registered invocation `execId`, and never
   * to another invocation, a later one included. Resolve false when that group is not live, as for
   * an unknown, pending or finished invocation. Reject when delivery cannot be confirmed: the
   * caller never retries, so a rejection may follow a delivery. A unit that cannot target exactly
   * omits this method, and the node then leaves the signal verb unimplemented for its lease.
   */
  signal?(execId: string, sig: ExecSignal): Promise<boolean>;
  /** Release the isolation resources permanently. May repeat cleanup, but never spawn or kill again. */
  cleanup(): Promise<void>;
}

export interface ExecClock {
  now(): number;
  schedule(ms: number, callback: () => void): () => void;
}

/** Receives phase boundaries for a caller-owned exec timeline. Diagnostic only. */
export interface ExecPhaseMarks {
  /**
   * The exec entered `phase` now, which ends the previous phase. Marks arrive in phase order,
   * and none arrives after `collect`, even from a launch that settles after the exec ended.
   */
  enter(phase: ExecPhase): void;
}

export interface ExecOptions {
  readonly unit: IsolationUnit;
  readonly kind: SandboxKind;
  readonly limits: Readonly<Resources>;
  /** Validated arguments from an authorized request with verified SSH stdin EOF. */
  readonly args: Readonly<Omit<ExecRequest["args"], "env">> & {
    /** Names and values as requested. No object is made of them before every name is allowed. */
    readonly env: readonly (readonly [name: string, value: string])[];
  };
  readonly allowedEnv: ReadonlySet<string>;
  readonly isCredentialValue: (value: string) => boolean;
  /** Lease lifetime signal. Abort with "preempted" or "lease_invalid" on lease termination. */
  readonly signal: AbortSignal;
  readonly stdout: (bytes: Uint8Array) => void;
  /** Discarded suffix bytes are for classification only and must never be forwarded. Retained bytes may be empty. */
  readonly stderr: (retained: Uint8Array, discarded?: Uint8Array) => void;
  readonly clock?: ExecClock;
  /** Timings only: the executor never reads anything back from the marks. */
  readonly phases?: ExecPhaseMarks;
}

export type StructuredExecResult = Readonly<
  ({ ok: true; result: StreamResult } | { ok: false; error: DataPlaneError }) & {
    outputLimited: boolean;
    /**
     * A required stop failed, or the backend refused the exec because the slot must be retired.
     * The lease owner must retire the slot rather than re-use it.
     */
    retireSlot: boolean;
  }
>;
