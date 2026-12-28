import type {
  DataPlaneError,
  DataPlaneVerb,
  ExecRequest,
  Flavour,
  GcRequest,
  GcResponse,
  GitInRequest,
  GitInResponse,
  PrepareRequest,
  PrepareResponse,
  Resources,
  SignalRequest,
  SignalResponse,
  StreamResult,
  SyncApplyRequest,
  SyncApplyResponse,
  SyncPlanRequest,
  SyncPlanResponse,
  Toolchains,
} from "@cell/contract";
import type { ArchiveReader, ExecOptions } from "@cell/executor";

import type { ExecLeaseBinding } from "../credentials.js";
import type { ExecTimingSink } from "./exec-timeline.js";

export type DataPlaneLease = Omit<
  ExecLeaseBinding,
  "authenticatedClient" | "maintenanceGranted"
> & {
  readonly limits: Pick<Resources, "timeoutS" | "outputMaxBytes">;
  readonly flavour: Flavour;
  readonly root: string;
  readonly toolchains: Toolchains;
  readonly canServe: boolean;
  readonly implementedVerbs: readonly DataPlaneVerb[];
  readonly transferMaxBytes?: number;
};

export type DataPlaneOperation = {
  readonly leaseId: string;
  readonly clientId: string;
  readonly requiresReadyWorkspace: boolean;
  readonly exclusive: boolean;
  /** Do not hold the scratch idle timer while this operation is in flight. */
  readonly idleNeutral?: true;
  readonly execId?: string;
};

type Terminated = "lease_invalid" | "preempted";
type RecheckFailure = Terminated | "grant" | "implementation" | "quota";
type Admission =
  | { readonly ok: false; readonly code: RecheckFailure | "unavailable" | "replay" }
  | {
      readonly ok: true;
      readonly signal: AbortSignal;
      // Release the activity and atomically report any terminal state before publishing the result.
      finish(refreshIdle: boolean): Terminated | undefined;
    };

export interface DataPlaneLeaseStore {
  lookup(leaseId: string): DataPlaneLease | undefined;
  // Read-only, advisory refusal before a request body is read. It takes no activity and
  // reserves nothing; begin() stays the authority after the body. "unavailable" reports a
  // workspace that begin() would refuse; "reject" a planId that no apply could match.
  // A git-in body passes no planId and is refused only for an unavailable workspace.
  precheck(operation: DataPlaneOperation, planId?: string): "unavailable" | "reject" | undefined;
  // The bytes applying this plan reads from the content store, each blob counted once. They are
  // reserved with the body, before a byte of it is read. Absent: the node supplies no files.
  suppliedMemory?(leaseId: string, planId: string): number;
  // Under the same exclusion as lease transitions, pass the current record to check before
  // testing readiness/conflicts. Read live workspace readiness from the persisted row under
  // that exclusion. WorkspaceSync's cache may only be stricter. Then reject a reused execId as
  // "replay" and atomically record a fresh ID with activity acquisition, retaining it through
  // finish for the life of the lease.
  // Idle-neutral operations don't hold off scratch idle expiry and always finish(false).
  // For other operations, finish(refreshIdle) refreshes the idle clock only when true,
  // after successful completion on a still-live lease. A false value still releases activity.
  // Abort the signal on lease termination.
  begin(
    operation: DataPlaneOperation,
    check: (current: DataPlaneLease | undefined) => RecheckFailure | undefined,
  ): Admission;
}

type Args<T> = T extends { verb: infer V; args: infer A } ? { verb: V; args: A } : never;
export type DataPlaneStructuredRequest =
  | Args<SyncPlanRequest | PrepareRequest | GcRequest>
  | (Args<SyncApplyRequest> & { readonly archive: ArchiveReader })
  | (Args<GitInRequest> & { readonly body: Uint8Array });

type StructuredReply =
  SyncPlanResponse | SyncApplyResponse | PrepareResponse | GcResponse | GitInResponse;
type Result<T> =
  { readonly ok: true; readonly reply: T } | { readonly ok: false; readonly error: DataPlaneError };
type Sink = (bytes: Uint8Array) => void;
type Context = { readonly lease: DataPlaneLease; readonly signal: AbortSignal };
export type DataPlaneExecRequest = Omit<Args<ExecRequest>, "args"> & {
  /** `env` lists the names and values the client asks for, before any allowlist is applied. */
  readonly args: Omit<ExecOptions["args"], "stdin"> & { readonly stdin: Uint8Array | null };
};

export interface DataPlaneVerbHandlers {
  structured(
    request: DataPlaneStructuredRequest,
    context: Context,
  ): Promise<Result<StructuredReply>>;
  // Deliver one signal to the lease's live exec with this ID; never another exec.
  signal(request: SignalRequest["args"], context: Context): Promise<Result<SignalResponse>>;
  // Stream capped child output and pass any discarded stderr suffix separately for classification.
  // The dispatcher owns stderr escaping, authoritative protocol trailers and SSH exit status.
  // `phases`, present only when exec timings are on, takes the executor's phase boundaries.
  exec(
    request: DataPlaneExecRequest,
    context: Context & Pick<ExecOptions, "stdout" | "stderr" | "phases">,
  ): Promise<Result<StreamResult> & { readonly outputLimited: boolean }>;
}

export type DataPlaneDependencies = {
  readonly node: string;
  readonly execTokenKey: Uint8Array;
  readonly now: () => number;
  readonly leaseStore: DataPlaneLeaseStore;
  readonly hasMaintenanceGrant: (clientId: string) => boolean;
  readonly handlers: DataPlaneVerbHandlers;
  /** Internal request-boundary observations; never part of the protocol reply. */
  readonly observeRejection?: (
    counter: "syncRejects" | "gitInRejects" | "decodeGuardTrips",
  ) => void;
  /** Node-wide limit on reserved sync-apply and git-in wire bytes and on the memory counted for an archive's entries, held through dispatch, and on the bytes an apply reads from the content store, held until its install has ended. Defaults to twice the largest apply, about 1.8 GiB. */
  readonly bodyBudgetBytes?: number;
  /** The same reservations one client may hold across leases, first reservation included. Defaults to the larger of half the effective bodyBudgetBytes and the largest apply (a maximal body and the entries of the fullest archive), capped at the budget, so one maximal upload always fits. */
  readonly bodyBudgetPerClientBytes?: number;
  /** Requests one client may have open at once, from arrival; an exclusive operation stops counting once it holds the workspace. Defaults to 128. */
  readonly maxRequestsPerClient?: number;
  /** The same limit for the requests of one lease, applied once the token is verified. Defaults to 8. */
  readonly maxRequestsPerLease?: number;
  /** Header bytes held for one client's requests until they end; half of it bounds one lease. Headers up to 64 KiB are not counted. Defaults to 128 MiB. */
  readonly headerBudgetPerClientBytes?: number;
  /** Minimum sustained sync-apply body rate once the grace period ends. Defaults to 1 MiB/s. */
  readonly bodyMinBytesPerSecond?: number;
  /** Grace period before the sync-apply body rate floor is enforced. Defaults to 5 s. */
  readonly bodyRateGraceMs?: number;
  /** Elapsed time allowed separately for the header and for body framing through EOF. Defaults to 60 s. */
  readonly readDeadlineMs?: number;
  /** Opt-in, diagnostic per-phase exec timings; absent means off. Never consulted for an outcome. */
  readonly execTimings?: ExecTimingSink;
};

export type HandleDataPlaneInput = {
  /** Trusted forced-command identity supplied by the embedder. */
  readonly clientId: string;
  readonly originalCommand: string;
  readonly stdin: ReadableStream<Uint8Array>;
  /**
   * Both sinks are called synchronously and may keep what they are given. Many small pieces of
   * child output that follow each other closely arrive joined, so the number of calls follows the
   * bytes and the elapsed time, not the lines or the child's writes.
   */
  readonly stdout: Sink;
  readonly stderr: Sink;
  readonly deps: DataPlaneDependencies;
};
