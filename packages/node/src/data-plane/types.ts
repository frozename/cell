import type {
  DataPlaneError,
  DataPlaneVerb,
  ExecRequest,
  Flavour,
  GcRequest,
  GcResponse,
  PrepareRequest,
  PrepareResponse,
  Resources,
  StreamResult,
  SyncApplyRequest,
  SyncApplyResponse,
  SyncPlanRequest,
  SyncPlanResponse,
  Toolchains,
} from "@cell/contract";
import type { ArchiveEntry } from "@cell/executor";

import type { ExecLeaseBinding } from "../credentials.js";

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
};

type Terminated = "lease_invalid" | "preempted";
type RecheckFailure = Terminated | "grant" | "implementation" | "quota";
type Admission =
  | { readonly ok: false; readonly code: RecheckFailure | "unavailable" }
  | {
      readonly ok: true;
      readonly signal: AbortSignal;
      // Release the activity and atomically report any terminal state before publishing the result.
      finish(success: boolean): Terminated | undefined;
    };

export interface DataPlaneLeaseStore {
  lookup(leaseId: string): DataPlaneLease | undefined;
  // Under the same exclusion as lease transitions, pass the current record to check before
  // testing readiness/conflicts and acquiring activity. Abort the signal on lease termination.
  begin(
    operation: DataPlaneOperation,
    check: (current: DataPlaneLease | undefined) => RecheckFailure | undefined,
  ): Admission;
}

type Args<T> = T extends { verb: infer V; args: infer A } ? { verb: V; args: A } : never;
export type DataPlaneStructuredRequest =
  | Args<SyncPlanRequest | PrepareRequest | GcRequest>
  | (Args<SyncApplyRequest> & { readonly entries: readonly ArchiveEntry[] });

type StructuredReply = SyncPlanResponse | SyncApplyResponse | PrepareResponse | GcResponse;
type Result<T> =
  { readonly ok: true; readonly reply: T } | { readonly ok: false; readonly error: DataPlaneError };
type Sink = (bytes: Uint8Array) => void;
type Context = { readonly lease: DataPlaneLease; readonly signal: AbortSignal };
export type DataPlaneExecRequest = Omit<Args<ExecRequest>, "args"> & {
  readonly args: Omit<ExecRequest["args"], "stdin"> & { readonly stdin: Uint8Array | null };
};

export interface DataPlaneVerbHandlers {
  structured(
    request: DataPlaneStructuredRequest,
    context: Context,
  ): Promise<Result<StructuredReply>>;
  // Stream raw child output only, with the granted output cap applied. The dispatcher owns stderr
  // escaping, authoritative protocol trailers and SSH exit status.
  exec(
    request: DataPlaneExecRequest,
    context: Context & { stdout: Sink; stderr: Sink },
  ): Promise<Result<StreamResult> & { readonly outputLimited: boolean }>;
}

export type DataPlaneDependencies = {
  readonly node: string;
  readonly execTokenKey: Uint8Array;
  readonly now: () => number;
  readonly leaseStore: DataPlaneLeaseStore;
  readonly hasMaintenanceGrant: (clientId: string) => boolean;
  readonly handlers: DataPlaneVerbHandlers;
};

export type HandleDataPlaneInput = {
  /** Trusted forced-command identity supplied by the embedder. */
  readonly clientId: string;
  readonly originalCommand: string;
  readonly stdin: ReadableStream<Uint8Array>;
  readonly stdout: Sink;
  readonly stderr: Sink;
  readonly deps: DataPlaneDependencies;
};
