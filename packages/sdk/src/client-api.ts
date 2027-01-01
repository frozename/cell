import type {
  AcquireRequest,
  AcquireResponse,
  ArchiveEntryInput,
  DataPlaneErrorCode,
  DeferReason,
  EpochS,
  ExecRequest,
  ExportOutputs,
  ExportPlanRequest,
  ExportPlanResponse,
  ExportReadRequest,
  ExportReadResponse,
  HelloRequest,
  ManifestEntry,
  PrepareRequest,
  PrepareResponse,
  ReleaseRequest,
  RenewRequest,
  RenewResponse,
  SignalRequest,
  StreamResult,
  SyncApplyRequest,
  SyncPlanRequest,
  SyncPlanResponse,
} from "@cell/contract";
import type { ExportTarMember } from "@cell/contract/untrusted";

type ClientOutput = { readonly stdout: string; readonly stderr: string };

/** A terminal transport failure with its contract-mapped reason and any decoded child output. */
export class DeferError extends Error {
  override readonly name = "DeferError";
  readonly reason: DeferReason;
  readonly output: Partial<ClientOutput>;
  /** The node's own code when it refused a data-plane request, where `reason` covers several. */
  readonly refusal: DataPlaneErrorCode | undefined;

  constructor(
    reason: DeferReason,
    output: Partial<ClientOutput> = {},
    refusal?: DataPlaneErrorCode,
  ) {
    super(reason);
    this.reason = reason;
    this.output = output;
    this.refusal = refusal;
  }
}

export type ClientGrant = Extract<AcquireResponse, { ok: true }>;

interface ClientControlTransport {
  acquire(request: AcquireRequest): Promise<AcquireResponse>;
  release(request: ReleaseRequest): Promise<void>;
  renew(request: RenewRequest): Promise<RenewResponse>;
}

/**
 * A verified `export-read` reply: the reply line, exactly the body bytes it describes, and the
 * tar's members, which are the selection in order with the size and digest the plan reported.
 */
export type ClientExportRead = ExportReadResponse & {
  readonly body: Uint8Array;
  readonly members: readonly ExportTarMember[];
};

interface ClientDataTransport {
  hello(request: HelloRequest): Promise<string>;
  syncPlan(request: SyncPlanRequest): Promise<SyncPlanResponse>;
  syncApply(request: SyncApplyRequest, archive: AsyncIterable<Uint8Array>): Promise<void>;
  prepare(request: PrepareRequest): Promise<PrepareResponse>;
  /** Return only after verifying the wire result and stripping framing from child output. */
  exec(request: ExecRequest): Promise<Pick<StreamResult, "rc" | "timedOut"> & ClientOutput>;
  signal(request: SignalRequest): Promise<void>;
  /** Refuse with `client_error`, sending nothing, unless the last hello and the claims carry both export verbs. */
  exportPlan(request: ExportPlanRequest): Promise<ExportPlanResponse>;
  /** Also refuse, sending nothing, a selection outside the last plan or after an exec since it. */
  exportRead(request: ExportReadRequest): Promise<ClientExportRead>;
}

type ClientSnapshot = {
  readonly manifest: readonly ManifestEntry[];
  readonly entries: readonly ArchiveEntryInput[];
  readonly lockfile?: { readonly digest: string };
  readonly bunVersion?: string;
};

/**
 * Opt-in result export (sandbox contract v1 section 10, off by default): the run declares these
 * outputs at acquire, then plans and reads every planned file after exec and before release. The
 * step runs whatever the exec's rc, a timeout's 124 included, since a failed check's outputs are
 * its evidence; the outcome keeps that rc and any timeout marker.
 */
export interface ClientExportOptIn {
  readonly outputs: ExportOutputs;
}

export interface RunClientDependencies {
  readonly control: ClientControlTransport;
  readonly connect: (grant: ClientGrant) => Promise<ClientDataTransport>;
  /** Supply a single validated, content-scanned snapshot and the configured exec environment. */
  readonly readLocal: (worktree: string) => Promise<{
    readonly client: string;
    readonly repoKey: string;
    readonly allowlisted: boolean;
    readonly disabled: boolean;
    readonly allowlistedExecEnv: Readonly<Record<string, string>>;
    readonly snapshot: ClientSnapshot;
  }>;
  readonly deferPolicy?: (argv: readonly [string, ...string[]]) => DeferReason | undefined;
  readonly disabled: boolean;
  readonly nowEpochS: () => EpochS;
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** Generate 128 fresh random bits encoded as lowercase hex. */
  readonly randomExecId: () => string;
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
  readonly onSigterm: (handler: () => void) => () => void | Promise<void>;
  /** Absent, the run declares no outputs and calls no export verb. */
  readonly export?: ClientExportOptIn;
}
