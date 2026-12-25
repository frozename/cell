import type { DeferReason, SandboxKind, SandboxOffer } from "@cell/contract";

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

export function runWithCandidates<Candidate extends PlacementCandidate, Result>(
  input: PlacementInput<Candidate, Result>,
): Promise<PlacementReport<Result>> {
  return Promise.resolve({
    outcome: { kind: "defer", reason: "KindNotOffered" },
    attempted: [],
    drifted: [],
    downMarks: input.downMarks,
  });
}
