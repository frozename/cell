import {
  type DeferReason,
  NodeSandboxRefusalSchema,
  type SandboxKind,
  type SandboxOffer,
} from "@cell/contract";

/**
 * Why an attempt failed. Two causes that sandbox v1 maps to `client_error` stay apart because only
 * they permit another candidate: a per-node tRPC `UNAUTHORIZED` and a data-plane `unavailable`.
 * A data-plane `tool_missing` is `ToolchainMissing`.
 */
export type PlacementFailure = DeferReason | "unauthorized" | "unavailable";

export type PlacementAttempt<Result> =
  | { readonly kind: "result"; readonly result: Result }
  | {
      readonly kind: "failure";
      readonly failure: PlacementFailure;
      /** True from the first byte of the exec header line, whether or not the node received it. */
      readonly execMayHaveBegun: boolean;
      /** When the failure was observed, on the clock of `PlacementInput.nowMs`. */
      readonly observedAtMs: number;
    };

export type PlacementOffer = Readonly<Pick<SandboxOffer, "enabled" | "draining">> & {
  readonly kinds: readonly SandboxKind[];
};

export type PlacementCandidate = {
  readonly node: string;
  /** `ContractMismatch` when the node's offer reports another contract version. */
  readonly offer: PlacementOffer | "ContractMismatch";
};

export type DownMark = {
  readonly reason: "ssh" | "transport";
  readonly observedAtMs: number;
};

export type PlacementProfile = {
  /** Permit one more execution, on another node, after a lost or preempted one. Unset is disabled. */
  readonly retryAfterExec?: boolean;
};

export type PlacementInput<Candidate extends PlacementCandidate, Result> = {
  /** In the fleet layer's offer order, which is kept. */
  readonly candidates: readonly Candidate[];
  readonly kind: SandboxKind;
  readonly placement: PlacementProfile;
  readonly nowMs: number;
  /** Marks by node, from earlier invocations. Keep them in memory only. */
  readonly downMarks: ReadonlyMap<string, DownMark>;
  /**
   * Run one candidate from acquire to release. Report every failure as a value. A failed release
   * is not a failure: report what the attempt had already concluded.
   */
  readonly attempt: (candidate: Candidate) => Promise<PlacementAttempt<Result>>;
};

export type PlacementOutcome<Result> =
  | { readonly kind: "result"; readonly node: string; readonly result: Result }
  | {
      readonly kind: "defer";
      readonly reason: DeferReason;
      /** The node the reason came from, absent when there was no candidate. */
      readonly node?: string;
    };

export type PlacementReport<Result> = {
  readonly outcome: PlacementOutcome<Result>;
  /** The nodes that counted as an attempt, in order. */
  readonly attempted: readonly string[];
  /** The nodes to raise a contract version drift alert for. */
  readonly drifted: readonly string[];
  /** The input marks plus those observed here. Concurrent callers keep the later mark per node. */
  readonly downMarks: ReadonlyMap<string, DownMark>;
};

type Deferral = Extract<PlacementOutcome<never>, { kind: "defer" }>;

type Progress<Result> = Omit<PlacementReport<Result>, "outcome"> & {
  readonly nowMs: number;
  /** Set once the invocation is decided. */
  readonly outcome?: PlacementOutcome<Result>;
  /** The execution that may have begun and is being retried. */
  readonly interrupted?: Deferral;
  readonly lastRefusal?: Deferral;
  readonly lastSkip?: { readonly node: string; readonly mark: DownMark };
};

const downMs = 60_000;

const offerChecks: readonly {
  readonly reason: DeferReason;
  readonly refuses: (offer: PlacementOffer, kind: SandboxKind) => boolean;
}[] = [
  { reason: "SandboxDisabled", refuses: (offer) => !offer.enabled },
  { reason: "Draining", refuses: (offer) => offer.draining },
  { reason: "KindNotOffered", refuses: (offer, kind) => !offer.kinds.includes(kind) },
];

const nextBeforeExec: ReadonlySet<PlacementFailure> = new Set<PlacementFailure>([
  ...NodeSandboxRefusalSchema.options,
  "ContractMismatch",
  "ssh",
  "transport",
  "preempted",
  "unauthorized",
  "unavailable",
]);

const nextAfterExec: ReadonlySet<PlacementFailure> = new Set<PlacementFailure>([
  "transport",
  "preempted",
]);

function offerRefusal(
  offer: PlacementCandidate["offer"],
  kind: SandboxKind,
): DeferReason | undefined {
  if (offer === "ContractMismatch") return offer;
  return offerChecks.find(({ refuses }) => refuses(offer, kind))?.reason;
}

function deferReason(failure: PlacementFailure): DeferReason {
  return failure === "unauthorized" || failure === "unavailable" ? "client_error" : failure;
}

function activeMark(progress: Progress<unknown>, node: string): DownMark | undefined {
  const mark = progress.downMarks.get(node);
  return mark !== undefined && progress.nowMs - mark.observedAtMs < downMs ? mark : undefined;
}

function afterSkip<Result>(
  progress: Progress<Result>,
  node: string,
  mark: DownMark,
): Progress<Result> {
  const { lastSkip } = progress;
  const newer = lastSkip === undefined || mark.observedAtMs > lastSkip.mark.observedAtMs;
  return newer ? { ...progress, lastSkip: { node, mark } } : progress;
}

function afterRefusal<Result>(
  progress: Progress<Result>,
  node: string,
  failure: PlacementFailure,
): Progress<Result> {
  return {
    ...progress,
    attempted: [...progress.attempted, node],
    drifted: failure === "ContractMismatch" ? [...progress.drifted, node] : progress.drifted,
    lastRefusal: { kind: "defer", reason: deferReason(failure), node },
  };
}

function afterAttempt<Result>(
  progress: Progress<Result>,
  node: string,
  attempt: PlacementAttempt<Result>,
  { retryAfterExec = false }: PlacementProfile,
): Progress<Result> {
  if (attempt.kind === "result") {
    const outcome = { kind: "result", node, result: attempt.result } as const;
    return { ...progress, attempted: [...progress.attempted, node], outcome };
  }
  const { failure, execMayHaveBegun, observedAtMs } = attempt;
  const deferral: Deferral = { kind: "defer", reason: deferReason(failure), node };
  const next: Progress<Result> = {
    ...afterRefusal(progress, node, failure),
    nowMs: observedAtMs,
    downMarks:
      failure === "ssh" || failure === "transport"
        ? new Map(progress.downMarks).set(node, { reason: failure, observedAtMs })
        : progress.downMarks,
  };
  if (!execMayHaveBegun) {
    if (nextBeforeExec.has(failure)) return next;
    return { ...next, outcome: progress.interrupted ?? deferral };
  }
  const retry = retryAfterExec && progress.interrupted === undefined && nextAfterExec.has(failure);
  return retry ? { ...next, interrupted: deferral } : { ...next, outcome: deferral };
}

function exhausted({ interrupted, lastRefusal, lastSkip }: Progress<unknown>): Deferral {
  const skipped: Deferral | undefined = lastSkip && {
    kind: "defer",
    reason: lastSkip.mark.reason,
    node: lastSkip.node,
  };
  return interrupted ?? lastRefusal ?? skipped ?? { kind: "defer", reason: "KindNotOffered" };
}

/**
 * Try the fleet layer's candidates in order under the llamactl placement profile v1. The only
 * effects are those of `attempt`: time and down marks are passed in, and marks are returned.
 */
export async function runWithCandidates<Candidate extends PlacementCandidate, Result>({
  candidates,
  kind,
  placement,
  nowMs,
  downMarks,
  attempt,
}: PlacementInput<Candidate, Result>): Promise<PlacementReport<Result>> {
  let progress: Progress<Result> = { nowMs, downMarks, attempted: [], drifted: [] };
  const considered = new Set<string>();
  for (const candidate of candidates) {
    const { node, offer } = candidate;
    if (considered.has(node)) continue;
    considered.add(node);
    const mark = activeMark(progress, node);
    if (mark !== undefined) {
      progress = afterSkip(progress, node, mark);
      continue;
    }
    const refusal = offerRefusal(offer, kind);
    progress =
      refusal === undefined
        ? afterAttempt(progress, node, await attempt(candidate), placement)
        : afterRefusal(progress, node, refusal);
    if (progress.outcome !== undefined) break;
  }
  return {
    outcome: progress.outcome ?? exhausted(progress),
    attempted: progress.attempted,
    drifted: progress.drifted,
    downMarks: progress.downMarks,
  };
}
