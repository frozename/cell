import type { ExecRequest, Resources, SandboxKind, StreamResult } from "@cell/contract";

export interface IsolationLeaseOptions {
  readonly leaseId: string;
  readonly workspaceRoot: string;
  readonly kind: SandboxKind;
  readonly limits: Readonly<Resources>;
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
  readonly limits: Readonly<Resources>;
  /** An aborted launch must not leave a process running, including if spawn is still pending. */
  readonly signal: AbortSignal;
}

export type IsolationExit = Readonly<Pick<StreamResult, "rc" | "cpuS" | "peakRssKiB">>;

export interface IsolationChild {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /** Resolve on foreground exit, independently of pipe EOF. Encode signal exits as 128 + signal. */
  readonly exited: Promise<IsolationExit>;
}

export interface IsolationUnit {
  spawn(options: IsolationSpawnOptions): Promise<IsolationChild>;
  /** With an ID, kill that invocation's group. Without one, kill the entire lease unit.
   * Resolve only after the target is stopped, without waiting for inherited pipe EOF. */
  kill(execId?: string): Promise<void>;
  /** Reset the lease's isolation resources before re-use. */
  cleanup(): Promise<void>;
}

export interface ExecClock {
  now(): number;
  schedule(ms: number, callback: () => void): () => void;
}

export interface ExecOptions {
  readonly unit: IsolationUnit;
  readonly kind: SandboxKind;
  readonly limits: Readonly<Resources>;
  /** Validated arguments from an authorized request with verified SSH stdin EOF. */
  readonly args: Readonly<ExecRequest["args"]>;
  readonly allowedEnv: ReadonlySet<string>;
  readonly isCredentialValue: (value: string) => boolean;
  /** Abort with "preempted" or "lease_invalid" on lease termination, or without a code on disconnect. */
  readonly signal: AbortSignal;
  readonly stdout: (bytes: Uint8Array) => void;
  readonly stderr: (bytes: Uint8Array) => void;
  readonly clock?: ExecClock;
}

export interface ExecResult {
  readonly sshExit: number;
  /** A required stop failed. The lease owner must retire the slot rather than re-use it. */
  readonly retireSlot: boolean;
}
