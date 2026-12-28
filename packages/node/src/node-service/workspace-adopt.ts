import type { Flavour, ManifestEntry } from "@cell/contract";
import type {
  IsolationBackend,
  WorkspaceAdoptionAttempt,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
  WorkspaceStorageBudget,
  WorkspaceTaintReason,
  WorkspaceTreeUsage,
  WorkspaceUnprovenReason,
} from "@cell/executor";

import { isAdoptionPreChange, isMoveUnsettled, WorkspaceMoveUnsettled } from "@cell/executor";

import type { ControlUnitLease } from "../control-plane/types.js";
import type { LeaseStore } from "../lease-store.js";
import type { WorkspaceReuseStore } from "../workspace-reuse-store.js";
import type { WorkspaceReuse } from "./workspace-provision.js";

export type Provisioned =
  | { readonly workspaceRoot: string; readonly origin: "fresh" }
  | {
      readonly workspaceRoot: string;
      readonly origin: "restored";
      readonly manifest: readonly ManifestEntry[];
      readonly ready: boolean;
    };

export type WorkspaceAdoptOutcome =
  | "adopted"
  | "fallback-fresh"
  | "rejected:fence"
  | `rejected:${WorkspaceTaintReason | WorkspaceUnprovenReason}`
  | "skipped:backend-unsupported"
  | "skipped:no-donor"
  | "skipped:over-quota"
  | "skipped:revalidate-only"
  | "skipped:storage-isolation"
  | "skipped:unsupported";
export type WorkspaceAdoptVerdict =
  "clean" | "drift" | `tainted:${WorkspaceTaintReason}` | `unproven:${WorkspaceUnprovenReason}`;
export type WorkspaceAdoptEvent = {
  readonly kind: "workspace-adopt";
  readonly leaseId: string;
  readonly donorId?: string;
  readonly outcome: WorkspaceAdoptOutcome;
  readonly verdict?: WorkspaceAdoptVerdict;
};

export type WorkspaceReuseStorageGate = (
  flavour: Flavour | undefined,
  classId: string | undefined,
) =>
  | {
      readonly required: boolean;
      readonly limit: "enforced" | "separated" | "unenforced" | undefined;
    }
  | undefined;

type ReuseBackend = Pick<
  IsolationBackend,
  | "adoptWorkspaceTree"
  | "quarantineWorkspaceTree"
  | "measureWorkspaceTree"
  | "measureQuarantinedTree"
  | "removeQuarantinedTree"
  | "sweepWorkspaceStage"
> & {
  readonly revalidateWorkspace?: (
    request: WorkspaceRevalidationRequest,
  ) => Promise<WorkspaceRevalidation | undefined>;
  readonly revalidateAndAdoptWorkspaceTree?: NonNullable<
    IsolationBackend["revalidateAndAdoptWorkspaceTree"]
  >;
};

export type WorkspaceAdoptDeps = {
  readonly createWorkspace: (id: string, slot?: string) => Promise<string>;
  readonly setOwned: (id: string, owned: boolean) => void;
  readonly reuse: WorkspaceReuse;
  readonly backend?: ReuseBackend | undefined;
  readonly reuseStore?: WorkspaceReuseStore | undefined;
  readonly workspaces?: Pick<LeaseStore, "markWorkspaceUnready" | "commitWorkspace"> | undefined;
  readonly reuseStorage?: WorkspaceReuseStorageGate | undefined;
  readonly workspaceStorageRemaining?: (() => WorkspaceStorageBudget) | undefined;
  readonly onWorkspaceAdopt?: ((event: WorkspaceAdoptEvent) => void) | undefined;
  /** Runs the inspection of a donor, and may delay it; a rejection before it ran changes nothing. */
  readonly inspecting?: (<T>(inspect: () => Promise<T>) => Promise<T>) | undefined;
};

export type AdoptLease = Pick<ControlUnitLease, "leaseId"> &
  Partial<
    Pick<
      ControlUnitLease,
      "client" | "kind" | "workspaceKey" | "flavour" | "class" | "slot" | "limits"
    >
  >;

/**
 * Every capability reuse depends on, including the ones only GC calls later:
 * a backend that can quarantine but not measure or remove `.quarantine` would
 * leave every rejected tree there forever.
 */
type AdoptionBackend = Required<
  Pick<
    ReuseBackend,
    | "revalidateWorkspace"
    | "adoptWorkspaceTree"
    | "quarantineWorkspaceTree"
    | "measureWorkspaceTree"
    | "measureQuarantinedTree"
    | "removeQuarantinedTree"
    | "sweepWorkspaceStage"
  >
> &
  Pick<ReuseBackend, "revalidateAndAdoptWorkspaceTree">;
type WorkspaceCommitter = NonNullable<WorkspaceAdoptDeps["workspaces"]>;
type ReuseClaim = NonNullable<ReturnType<WorkspaceReuseStore["claimForReuse"]>>;
type EmitAdoption = (
  outcome: WorkspaceAdoptOutcome,
  donorId?: string,
  verdict?: WorkspaceAdoptVerdict,
) => void;
type ReusableVerdict = Extract<
  WorkspaceRevalidation,
  { readonly verdict: "clean" } | { readonly verdict: "drift" }
>;
type SuspectVerdict = Extract<
  WorkspaceRevalidation,
  { readonly verdict: "tainted" } | { readonly verdict: "unproven" }
>;
type ReuseSelection =
  | {
      readonly kind: "skip";
      readonly outcome:
        | "skipped:unsupported"
        | "skipped:backend-unsupported"
        | "skipped:storage-isolation"
        | "skipped:no-donor";
    }
  | {
      readonly kind: "claim";
      readonly backend: AdoptionBackend;
      readonly reuseStore: WorkspaceReuseStore;
      readonly workspaces: WorkspaceCommitter;
      readonly claim: ReuseClaim;
    };

/**
 * The fenced mkdir sequence every outcome falls back to; identical to off mode.
 * The admitted slot is offered first, and a backend that cannot place the
 * workspace there retries in any free slot — a slot may still hold the binding
 * of a previous lease's retained workspace, which removal proves gone only once
 * the tree is removed.
 */
export async function provisionFresh(
  deps: Pick<WorkspaceAdoptDeps, "createWorkspace" | "setOwned">,
  leaseId: string,
  slot?: string,
): Promise<Provisioned | undefined> {
  // A failed mkdir is not proof that a pre-existing tree belongs to this grant.
  deps.setOwned(leaseId, false);
  let workspaceRoot: string;
  try {
    workspaceRoot = await deps.createWorkspace(leaseId, slot);
  } catch {
    if (slot === undefined) return undefined;
    try {
      workspaceRoot = await deps.createWorkspace(leaseId);
    } catch {
      return undefined;
    }
  }
  deps.setOwned(leaseId, true);
  return { workspaceRoot, origin: "fresh" };
}

function verdictLabel(verdict: WorkspaceRevalidation): WorkspaceAdoptVerdict;
function verdictLabel(
  verdict: WorkspaceRevalidation | undefined,
): WorkspaceAdoptVerdict | undefined;
function verdictLabel(
  verdict: WorkspaceRevalidation | undefined,
): WorkspaceAdoptVerdict | undefined {
  if (verdict === undefined) return undefined;
  switch (verdict.verdict) {
    case "clean":
    case "drift":
      return verdict.verdict;
    case "tainted":
      return `tainted:${verdict.reason}`;
    case "unproven":
      return `unproven:${verdict.reason}`;
  }
}

function isAdoptionBackend(backend: ReuseBackend | undefined): backend is AdoptionBackend {
  if (backend === undefined) return false;
  return (
    backend.revalidateWorkspace !== undefined &&
    backend.adoptWorkspaceTree !== undefined &&
    backend.quarantineWorkspaceTree !== undefined &&
    backend.measureWorkspaceTree !== undefined &&
    backend.measureQuarantinedTree !== undefined &&
    backend.removeQuarantinedTree !== undefined &&
    backend.sweepWorkspaceStage !== undefined
  );
}

function storageIsolationBlocked(isolation: ReturnType<WorkspaceReuseStorageGate>): boolean {
  return (
    isolation?.required === true &&
    isolation.limit !== "enforced" &&
    isolation.limit !== "separated"
  );
}

function selectReuse(deps: WorkspaceAdoptDeps, lease: AdoptLease): ReuseSelection {
  if (deps.reuseStore === undefined || deps.workspaces === undefined) {
    return { kind: "skip", outcome: "skipped:unsupported" };
  }
  if (!isAdoptionBackend(deps.backend))
    return { kind: "skip", outcome: "skipped:backend-unsupported" };
  if (storageIsolationBlocked(deps.reuseStorage?.(lease.flavour, lease.class))) {
    return { kind: "skip", outcome: "skipped:storage-isolation" };
  }
  const { client, kind, workspaceKey, flavour, class: classId } = lease;
  if (
    client === undefined ||
    kind === undefined ||
    workspaceKey === undefined ||
    flavour === undefined ||
    classId === undefined
  ) {
    return { kind: "skip", outcome: "skipped:no-donor" };
  }
  // Only a donor on this flavour and class lives under the same backend root.
  const claim = deps.reuseStore.claimForReuse(client, kind, workspaceKey, lease.leaseId, {
    flavour,
    classId,
  });
  if (claim === undefined) return { kind: "skip", outcome: "skipped:no-donor" };
  return {
    kind: "claim",
    backend: deps.backend,
    reuseStore: deps.reuseStore,
    workspaces: deps.workspaces,
    claim,
  };
}

function suspect(verdict: WorkspaceRevalidation): verdict is SuspectVerdict {
  return verdict.verdict === "tainted" || verdict.verdict === "unproven";
}

function workspaceFence(workspaces: WorkspaceCommitter, leaseId: string): number | undefined {
  try {
    return workspaces.markWorkspaceUnready(leaseId);
  } catch {
    return undefined;
  }
}

type Located = "present" | "absent" | "unknown";

/** Where a tree is after a helper failure; an unmeasurable path proves nothing. */
async function locate(measure: () => Promise<WorkspaceTreeUsage | undefined>): Promise<Located> {
  try {
    return (await measure()) === undefined ? "absent" : "present";
  } catch {
    return "unknown";
  }
}

/**
 * Run one tree move with every name it touches reserved. The reservation is
 * dropped only once the helper's exit is confirmed (it returned, or failed
 * with a settled error); an unsettled helper may still rename later, so GC
 * keeps away from those names until the reservation's grace period is over.
 * A failure to reserve means the helper never ran: a settled failure.
 */
async function reservedMove<T>(
  reuseStore: WorkspaceReuseStore,
  ids: readonly string[],
  move: () => Promise<T>,
): Promise<T> {
  reuseStore.beginMove(ids);
  let settled = true;
  try {
    return await move();
  } catch (error) {
    settled = !isMoveUnsettled(error);
    throw error;
  } finally {
    if (settled) {
      try {
        reuseStore.endMove(ids);
      } catch {
        // A stale reservation only delays GC until its grace period is over.
      }
    }
  }
}

async function quarantineQuietly(
  backend: AdoptionBackend,
  reuseStore: WorkspaceReuseStore,
  id: string,
): Promise<void> {
  try {
    await reservedMove(reuseStore, [id], () => backend.quarantineWorkspaceTree(id));
  } catch {
    // The row is already quarantined: GC reaps <root>/<id> and .quarantine/<id> after the lease ends.
  }
}

function overBudget(
  usage: WorkspaceTreeUsage | undefined,
  remaining: WorkspaceStorageBudget | undefined,
): boolean {
  return (
    remaining !== undefined &&
    usage !== undefined &&
    (usage.bytes > remaining.bytes || usage.inodes > remaining.entries)
  );
}

function recordOverQuota(
  reuseStore: WorkspaceReuseStore,
  donorId: string,
  usage: WorkspaceTreeUsage,
): void {
  try {
    reuseStore.recordDonorUsage(donorId, usage);
  } catch {
    // Without the cache the next acquire on the key measures again.
  }
}

/**
 * A donor measured over budget within the cache window is skipped without
 * another tree walk; the cached size is checked against the current budget, so
 * a larger budget falls through to a fresh measurement before any adoption.
 * Undefined means no budget rejects the donor and it goes on to revalidation.
 */
async function donorBudget(
  deps: WorkspaceAdoptDeps,
  backend: AdoptionBackend,
  reuseStore: WorkspaceReuseStore,
  donorId: string,
): Promise<SuspectVerdict | "over-quota" | undefined> {
  const remaining = deps.workspaceStorageRemaining?.();
  if (overBudget(reuseStore.recentDonorUsage(donorId), remaining)) return "over-quota";
  // Without a budget no size can reject the donor, and a missing tree fails the revalidation
  // walk below as inspector-failed, so only a budgeted lease pays for the measurement walk.
  if (remaining !== undefined) {
    try {
      const usage = await backend.measureWorkspaceTree(donorId);
      if (usage === undefined) return { verdict: "unproven", reason: "inspector-failed" };
      if (overBudget(usage, remaining)) {
        recordOverQuota(reuseStore, donorId, usage);
        return "over-quota";
      }
    } catch {
      return { verdict: "unproven", reason: "inspector-failed" };
    }
  }
  return undefined;
}

// Only the member views the donor recorded at its end may leave an empty
// <member>/node_modules mountpoint behind; the root view is always managed.
function donorRequest(
  reuseStore: WorkspaceReuseStore,
  donorId: string,
): WorkspaceRevalidationRequest {
  return {
    leaseId: donorId,
    manifest: reuseStore.donorManifest(donorId),
    managedViews: reuseStore.donorViews(donorId),
  };
}

async function revalidateDonor(
  backend: AdoptionBackend,
  reuseStore: WorkspaceReuseStore,
  donorId: string,
): Promise<WorkspaceRevalidation> {
  try {
    const verdict = await backend.revalidateWorkspace(donorRequest(reuseStore, donorId));
    return verdict ?? { verdict: "unproven", reason: "inspector-failed" };
  } catch {
    return { verdict: "unproven", reason: "inspector-failed" };
  }
}

async function rejectSuspectDonor(
  backend: AdoptionBackend,
  reuseStore: WorkspaceReuseStore,
  leaseId: string,
  donorId: string,
  verdict: SuspectVerdict,
  emit: EmitAdoption,
): Promise<void> {
  try {
    await reservedMove(reuseStore, [donorId], () => backend.quarantineWorkspaceTree(donorId));
    reuseStore.markQuarantined(donorId, leaseId);
  } catch (error) {
    // The rename may have landed before the helper reported failure (an fsync
    // after renameat), or may still land if the helper outlived its timeout.
    // Only a confirmed absence under .quarantine, measured after the helper
    // exited, releases the donor to ordinary GC at its own path; otherwise the
    // quarantine pass covers both locations.
    const quarantined = isMoveUnsettled(error)
      ? "unknown"
      : await locate(() => backend.measureQuarantinedTree(donorId));
    if (quarantined === "absent") reuseStore.releaseClaim(donorId, leaseId, { tainted: true });
    else reuseStore.markQuarantined(donorId, leaseId);
  }
  emit(`rejected:${verdict.reason}`, donorId, verdictLabel(verdict));
}

type Adoption = {
  readonly deps: WorkspaceAdoptDeps;
  readonly backend: AdoptionBackend;
  readonly reuseStore: WorkspaceReuseStore;
  readonly workspaces: WorkspaceCommitter;
  readonly leaseId: string;
  /** The admitted slot; a renaming backend places the adopted tree inside it. */
  readonly slot: string | undefined;
  /** The lease's class limits; an in-place backend checks the donor slot's quota against them. */
  readonly limits: AdoptLease["limits"];
  readonly donorId: string;
  readonly emit: EmitAdoption;
};

/**
 * The adopt helper failed, but the rename may have landed before it reported
 * (an fsync after renameat). A tree at the lease name, or one that cannot be
 * ruled out, is adopted-but-suspect: the row is quarantined before anything
 * else so it is never donated and GC reaps it, and the donor claim stays for
 * the stale-claim pass. Only a confirmed absence releases the donor. A helper
 * whose exit was never confirmed may still rename later, so its absence proves
 * nothing: both names stay reserved, and no GC pass measures or settles either
 * of them until the reservation's grace period is over. The exclusive rename
 * never lands on the fresh directory made below.
 */
async function recoverFailedAdopt(
  { deps, backend, reuseStore, leaseId, slot, donorId, emit }: Adoption,
  verdict: ReusableVerdict | undefined,
  unsettled: boolean,
): Promise<Provisioned | undefined> {
  const target = unsettled ? "unknown" : await locate(() => backend.measureWorkspaceTree(leaseId));
  if (target === "absent") {
    reuseStore.releaseClaim(donorId, leaseId, { tainted: true });
  } else {
    reuseStore.markLeaseQuarantined(leaseId);
    if (target === "present") await quarantineQuietly(backend, reuseStore, leaseId);
  }
  emit("fallback-fresh", donorId, verdictLabel(verdict));
  // An occupied lease name fails the fenced mkdir and with it this acquire.
  return await provisionFresh(deps, leaseId, slot);
}

/**
 * The snapshot the adopter restores. Stale paths are on disk but outside any
 * manifest; an empty unready snapshot makes the first sync inspect the tree,
 * which reports them as present and unwanted so its plan removes them.
 */
function restoredManifest(verdict: ReusableVerdict): readonly ManifestEntry[] {
  return verdict.verdict === "drift" && (verdict.stale?.length ?? 0) > 0 ? [] : verdict.manifest;
}

async function failedAdoption(
  adoption: Adoption,
  verdict: ReusableVerdict | undefined,
  error: unknown,
): Promise<Provisioned | undefined> {
  const { deps, reuseStore, leaseId, slot, donorId, emit } = adoption;
  if (isAdoptionPreChange(error)) {
    // An in-place adoption refused before any change: no binding, tree, or rename was
    // touched, and no helper is left that could touch them. The donor keeps its claim
    // released untainted and its normal non-reuse path; this lease provisions fresh.
    reuseStore.releaseClaim(donorId, leaseId, { tainted: false });
    emit("fallback-fresh", donorId, verdictLabel(verdict));
    return await provisionFresh(deps, leaseId, slot);
  }
  return await recoverFailedAdopt(adoption, verdict, isMoveUnsettled(error));
}

async function adoptValidatedDonor(
  adoption: Adoption,
  verdict: ReusableVerdict,
  fence: number,
): Promise<Provisioned | undefined> {
  const { deps, backend, reuseStore, leaseId, slot, limits, donorId } = adoption;
  deps.setOwned(leaseId, false);
  let workspaceRoot: string;
  try {
    workspaceRoot = await reservedMove(reuseStore, [donorId, leaseId], () =>
      backend.adoptWorkspaceTree(donorId, leaseId, slot, limits),
    );
  } catch (error) {
    return await failedAdoption(adoption, verdict, error);
  }
  return await bindAdopted(adoption, verdict, fence, workspaceRoot);
}

/** The adoption landed: the tree is bound to this lease, or quarantined if its fence moved. */
async function bindAdopted(
  adoption: Adoption,
  verdict: ReusableVerdict,
  fence: number,
  workspaceRoot: string,
): Promise<Provisioned | undefined> {
  const { deps, backend, reuseStore, workspaces, leaseId, slot, donorId, emit } = adoption;
  // The backend's adoption swept the donor's stage residue and publish marker by the donor key
  // with the rename; anything it left is swept by the stale-claim pass before settling.
  reuseStore.markAdopted(donorId, leaseId);
  deps.setOwned(leaseId, true);
  const ready = verdict.verdict === "clean";
  if (
    ready &&
    !workspaces.commitWorkspace(leaseId, verdict.manifest, new AbortController().signal, fence)
  ) {
    // Taint the row before the quarantine rename: if that rename fails or the
    // node dies, the adopted tree is never donatable and the quarantine pass
    // reaps <root>/<id> and .quarantine/<id> once the lease ends. If the rename
    // did not land, the name stays occupied, the fresh mkdir fails and so does
    // this acquire; that is the accepted cost of never binding the tree.
    reuseStore.markLeaseQuarantined(leaseId);
    await quarantineQuietly(backend, reuseStore, leaseId);
    emit("rejected:fence", donorId, verdictLabel(verdict));
    return await provisionFresh(deps, leaseId, slot);
  }
  emit("adopted", donorId, verdictLabel(verdict));
  return { workspaceRoot, origin: "restored", manifest: restoredManifest(verdict), ready };
}

type DonorEvidence = { suspect: boolean };

type Prepared =
  | {
      readonly kind: "done";
      readonly outcome: WorkspaceAdoptOutcome;
      readonly verdict?: WorkspaceRevalidation;
    }
  | { readonly kind: "suspect"; readonly verdict: SuspectVerdict }
  | { readonly kind: "adopt"; readonly verdict: ReusableVerdict; readonly fence: number }
  | {
      readonly kind: "attempted";
      readonly attempt: Exclude<WorkspaceAdoptionAttempt, { readonly kind: "refused" }>;
      readonly fence: number;
    };

type OneStepBackend = AdoptionBackend &
  Required<Pick<ReuseBackend, "revalidateAndAdoptWorkspaceTree">>;

function offersOneStep(backend: AdoptionBackend): backend is OneStepBackend {
  return backend.revalidateAndAdoptWorkspaceTree !== undefined;
}

/** An unsettled attempt, rethrown through reservedMove so that its names stay reserved. */
class UnsettledAttempt extends WorkspaceMoveUnsettled {
  readonly attempt: WorkspaceAdoptionAttempt;

  constructor(attempt: WorkspaceAdoptionAttempt) {
    super("workspace adoption helper exit could not be confirmed");
    this.attempt = attempt;
  }
}

/**
 * Run the one-step adoption with both names reserved, since it may rename. The reservation
 * outlives an attempt whose helper exit was never confirmed, exactly as for a separate adopt.
 * A step that rejects may have renamed too, so it is a failed attempt, never a refusal.
 */
async function reservedAttempt(
  reuseStore: WorkspaceReuseStore,
  ids: readonly string[],
  step: () => Promise<WorkspaceAdoptionAttempt>,
): Promise<WorkspaceAdoptionAttempt> {
  try {
    return await reservedMove(reuseStore, ids, async () => {
      const attempt = await step();
      if (attempt.kind === "failed" && isMoveUnsettled(attempt.error))
        throw new UnsettledAttempt(attempt);
      return attempt;
    });
  } catch (error) {
    return error instanceof UnsettledAttempt ? error.attempt : { kind: "failed", error };
  }
}

/**
 * Revalidate and adopt in the backend's one step. A refusal moved nothing and is handled as
 * the separate revalidation's suspect verdict; anything else may have renamed and is settled
 * after the claim, exactly as a separate adopt is.
 */
async function attemptAdoption(
  adoption: Adoption,
  backend: OneStepBackend,
  fence: number,
  evidence: DonorEvidence,
): Promise<Prepared> {
  const { deps, reuseStore, leaseId, slot, limits, donorId } = adoption;
  const request = donorRequest(reuseStore, donorId);
  deps.setOwned(leaseId, false);
  const attempt = await reservedAttempt(reuseStore, [donorId, leaseId], () =>
    backend.revalidateAndAdoptWorkspaceTree(request, leaseId, slot, limits),
  );
  if (attempt.kind !== "refused") return { kind: "attempted", attempt, fence };
  evidence.suspect = true;
  reuseStore.taintClaim(donorId, leaseId);
  return { kind: "suspect", verdict: attempt.verdict };
}

// Everything between the claim and the first rename. Each exit that does not
// rename releases the claim, so a donor is never left pointing at this lease.
// Only donor-side evidence (a suspect verdict) taints it; a failure on the
// adopter's side releases it untainted with its manifest hint kept. The one-step
// adoption is the exception that may rename here: it never throws once its step has
// run, so a throw that reaches the caller still proves nothing moved.
async function prepareAdoption(adoption: Adoption, evidence: DonorEvidence): Promise<Prepared> {
  const { deps, backend, reuseStore, workspaces, leaseId, donorId } = adoption;
  const release = (tainted: boolean): void => {
    reuseStore.releaseClaim(donorId, leaseId, { tainted });
  };
  const fence = workspaceFence(workspaces, leaseId);
  if (fence === undefined) {
    release(false);
    return { kind: "done", outcome: "fallback-fresh" };
  }
  const budget = await donorBudget(deps, backend, reuseStore, donorId);
  if (budget === "over-quota") {
    release(false);
    return { kind: "done", outcome: "skipped:over-quota" };
  }
  // Revalidate-only never renames, so it keeps the separate revalidation.
  if (budget === undefined && deps.reuse !== "revalidate-only" && offersOneStep(backend))
    return await attemptAdoption(adoption, backend, fence, evidence);
  const verdict = budget ?? (await revalidateDonor(backend, reuseStore, donorId));
  evidence.suspect = suspect(verdict);
  if (deps.reuse === "revalidate-only") {
    release(suspect(verdict));
    return { kind: "done", outcome: "skipped:revalidate-only", verdict };
  }
  if (suspect(verdict)) {
    reuseStore.taintClaim(donorId, leaseId);
    return { kind: "suspect", verdict };
  }
  return { kind: "adopt", verdict, fence };
}

export async function provisionWithReuse(
  deps: WorkspaceAdoptDeps,
  lease: AdoptLease,
): Promise<Provisioned | undefined> {
  const { leaseId } = lease;
  const emit: EmitAdoption = (outcome, donorId, verdict): void => {
    try {
      deps.onWorkspaceAdopt?.({
        kind: "workspace-adopt",
        leaseId,
        ...(donorId === undefined ? {} : { donorId }),
        outcome,
        ...(verdict === undefined ? {} : { verdict }),
      });
    } catch {
      // Telemetry never changes the provisioning outcome.
    }
  };
  const fresh = async (): Promise<Provisioned | undefined> =>
    await provisionFresh(deps, leaseId, lease.slot);
  const selection = selectReuse(deps, lease);
  if (selection.kind === "skip") {
    emit(selection.outcome);
    return await fresh();
  }
  const { backend, reuseStore, workspaces, claim } = selection;
  const { donorId } = claim;
  const adoption: Adoption = {
    deps,
    backend,
    reuseStore,
    workspaces,
    leaseId,
    slot: lease.slot,
    limits: lease.limits,
    donorId,
    emit,
  };
  let prepared: Prepared;
  const evidence: DonorEvidence = { suspect: false };
  try {
    const prepare = (): Promise<Prepared> => prepareAdoption(adoption, evidence);
    prepared = await (deps.inspecting === undefined ? prepare() : deps.inspecting(prepare));
  } catch {
    // A throw before any rename (a budget probe, the store) must not strand the
    // claim; it taints the donor only when the donor itself looked suspect.
    reuseStore.releaseClaim(donorId, leaseId, { tainted: evidence.suspect });
    prepared = { kind: "done", outcome: "fallback-fresh" };
  }
  switch (prepared.kind) {
    case "done":
      emit(prepared.outcome, donorId, verdictLabel(prepared.verdict));
      return await fresh();
    case "suspect":
      await rejectSuspectDonor(backend, reuseStore, leaseId, donorId, prepared.verdict, emit);
      return await fresh();
    case "adopt":
      return await adoptValidatedDonor(adoption, prepared.verdict, prepared.fence);
    case "attempted":
      return prepared.attempt.kind === "adopted"
        ? await bindAdopted(
            adoption,
            prepared.attempt.verdict,
            prepared.fence,
            prepared.attempt.workspaceRoot,
          )
        : await failedAdoption(adoption, prepared.attempt.verdict, prepared.attempt.error);
  }
}
