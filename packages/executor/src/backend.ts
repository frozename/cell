import type { Flavour, Resources, SandboxKind } from "@cell/contract";

import type { IsolationLeaseOptions, IsolationUnit } from "./exec/types.js";
import type {
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
} from "./workspace/sync-types.js";

export interface BackendProbe {
  readonly available: boolean;
  readonly detail: string;
}

export type ReusableRevalidation = Extract<
  WorkspaceRevalidation,
  { readonly verdict: "clean" } | { readonly verdict: "drift" }
>;
export type SuspectRevalidation = Extract<
  WorkspaceRevalidation,
  { readonly verdict: "tainted" } | { readonly verdict: "unproven" }
>;

/** The outcome of one revalidate-and-adopt step; see revalidateAndAdoptWorkspaceTree. */
export type WorkspaceAdoptionAttempt =
  | { readonly kind: "refused"; readonly verdict: SuspectRevalidation }
  | {
      readonly kind: "adopted";
      readonly verdict: ReusableRevalidation;
      readonly workspaceRoot: string;
    }
  | { readonly kind: "failed"; readonly verdict?: ReusableRevalidation; readonly error: unknown };

export interface WorkspaceTreeUsage {
  readonly bytes: number;
  readonly inodes: number;
}

/**
 * What a backend knows of the place an unused lease had: it freed one, none was reserved, or it
 * cannot prove either.
 */
export type UnusedWorkspace = "freed" | "nothing-reserved" | "unproven";

/** One isolation mechanism. Implementations live in @cell/backends, one directory per host OS. */
export interface IsolationBackend {
  readonly flavour: Flavour;
  probe(): Promise<BackendProbe>;
  /** Complete inventory of lease units not yet removed. Rejects if completeness is unproven.
   * An omitted method or an `"unsupported"` result supplies no evidence of absence. */
  listLiveLeaseIds?(): Promise<ReadonlySet<string> | "unsupported">;
  /**
   * Removes resources that can only belong to a dead prior node process before startup
   * inventory reports their names as live. The node invokes it before accepting lease work.
   * Rejection schedules another reclaim attempt and keeps inventory inconclusive, except when
   * it carries `inventoryEvidenceUsable: true` because every failure was skipped before a
   * mutating removal was dispatched; that retry does not invalidate the live-unit listing.
   */
  reclaimOrphanedUnits?(): Promise<void>;
  /**
   * Drops the record that makes `listLiveLeaseIds` report a lease with no unit yet, for a lease
   * that ended while this process held no unit for it: one a prior node process acquired and
   * never used. It never removes a unit and leaves a lease this process registered alone. The
   * node calls it when it ends such a lease; the next inventory then decides from what is listed.
   */
  discardUnusedLease?(leaseId: string): Promise<void>;
  /** Creates exactly one new empty directory for the lease exclusively and returns the path
   * accepted by createLease. A backend with a provisioned workspace slot pool takes the admitted
   * slot as `slot` and places the directory inside it. Fails if the directory already exists. */
  createWorkspace?(leaseId: string, slot?: string): Promise<string>;
  /**
   * Required to admit leases. Pending probe-only backends leave this undefined. A creation that
   * fails without proof that its unit is gone and stays gone rejects with UnitRemovalUnproven, so
   * the lease's owner can ask for the removal again.
   */
  createLease?(options: IsolationLeaseOptions): Promise<IsolationUnit>;
  /**
   * Whether this backend's units for `kind` offer the hardened `git-in` importer. The node offers
   * a kind whose workspace arrives only through git-in just when this is true for it; omitted
   * means no unit imports.
   */
  offersGitImport?(kind: SandboxKind): boolean;
  /**
   * Required when createLease provides an applier with applyBatch. Recovery cannot
   * create or inspect a new lease to discover its applier, so a lease-creating backend
   * must provide this check to recover retained workspaces. A backend without batch
   * publication can report false. A pending or uncheckable publish leaves the
   * workspace unready and the node may end the lease.
   */
  hasUnfinishedWorkspacePublish?(leaseId: string): Promise<boolean>;
  /** Implement together with removeWorkspaceTree. Missing directory returns undefined. */
  measureWorkspaceTree?(leaseId: string): Promise<WorkspaceTreeUsage | undefined>;
  /** Idempotently remove only this lease's tree and staging residue without following links. */
  removeWorkspaceTree?(leaseId: string): Promise<void>;
  /**
   * Proves a retained workspace tree is safe to bind before a new lease adopts it.
   * When omitted, cross-lease workspace reuse is DISABLED for this backend and a
   * retained tree is never trusted. The implementation recomputes the tree's
   * manifest in a no-follow helper process, proves the tree holds no unmanaged
   * protected component, and maps every helper or content failure to a verdict;
   * it does not reject.
   */
  revalidateWorkspace?(request: WorkspaceRevalidationRequest): Promise<WorkspaceRevalidation>;
  /**
   * Renames the donor's tree to the new lease after a clean or drift
   * revalidation: `<workspaceRoot>/<donorId>` to `<workspaceRoot>/<newLeaseId>`
   * on a plain backend. A backend with a provisioned workspace slot pool adopts
   * in place instead: a rename could cross a project-quota boundary the kernel
   * refuses, so the implementation transfers the donor's slot binding to the new
   * lease atomically and the tree stays where the donor's project already charges
   * it. `limits` are the new lease's class limits; the in-place implementation
   * must verify, before any transfer, that the donor's slot quota matches that
   * budget and refuse otherwise. `slot` names the admitted pool entry exactly as
   * createWorkspace takes it; an in-place implementation ignores it, because the
   * tree cannot move to another slot. Same-device only on a renaming backend:
   * the implementation must fail on EXDEV or another device, must refuse an
   * existing target, and must not follow links. Returns the adopted path, the
   * same value createWorkspace would return for the new id. Never copies a tree.
   * A helper that may still be running when this rejects must reject with
   * WorkspaceMoveUnsettled. Once the rename or transfer has landed, the
   * implementation sweeps the donor's staging residue and publish marker by the
   * donor id, never the new lease's; a failed sweep never fails the adoption,
   * because the stale-claim pass sweeps the donor id again before settling it.
   */
  adoptWorkspaceTree?(
    donorId: string,
    newLeaseId: string,
    slot?: string,
    limits?: Resources,
  ): Promise<string>;
  /**
   * Optional: revalidateWorkspace and adoptWorkspaceTree as one step, for a backend that can
   * walk, judge and rename the donor's tree in a single helper process. `request.leaseId` is
   * the donor. The result is exactly what the two steps would have produced: "refused" carries
   * the tainted or unproven verdict and proves nothing was renamed; "adopted" carries the clean
   * or drift verdict and the adopted path; "failed" carries the adoption's own error, with the
   * same WorkspaceMoveUnsettled and WorkspaceAdoptionPreChange meanings adoptWorkspaceTree
   * gives it, and the verdict when the walk produced one. The rename lands only on a clean or
   * drift verdict computed from the walk of this same call. Never rejects for a helper or
   * content failure; a caller treats a rejection as a failed attempt whose rename may have
   * landed. Without this method the caller runs the two steps itself.
   */
  revalidateAndAdoptWorkspaceTree?(
    request: WorkspaceRevalidationRequest,
    newLeaseId: string,
    slot?: string,
    limits?: Resources,
  ): Promise<WorkspaceAdoptionAttempt>;
  /**
   * Renames the lease's tree — wherever the backend places it — to
   * `<workspaceRoot>/.quarantine/<leaseId>`, creating `.quarantine` mode 0700
   * when missing, on the same device. Fails rather than copies on EXDEV or a
   * different device. The `.quarantine` name is reserved: it is never a valid
   * lease id. Rejects with WorkspaceMoveUnsettled when the helper may still be
   * running.
   */
  quarantineWorkspaceTree?(leaseId: string): Promise<void>;
  /** Same semantics as measureWorkspaceTree under `<workspaceRoot>/.quarantine`. */
  measureQuarantinedTree?(leaseId: string): Promise<WorkspaceTreeUsage | undefined>;
  /** Same semantics as removeWorkspaceTree under `<workspaceRoot>/.quarantine`. */
  removeQuarantinedTree?(leaseId: string): Promise<void>;
  /**
   * Sweeps only this lease id's staging residue and clears its publish marker,
   * never a tree. Used by the stale-claim pass for a donor whose tree was renamed
   * away by adoption, so its own removal never runs. Idempotent; resolves when
   * nothing is left.
   */
  sweepWorkspaceStage?(leaseId: string): Promise<void>;
  /**
   * Lifecycle-retention proof that no workspace artifact remains for an ended lease:
   * sweep this lease id's staging residue and publish marker in every slot it can have
   * occupied, release only slot state whose tree or quarantined tree is already absent,
   * and resolve only after positively confirming that neither a binding nor a quarantine
   * hold remains. Never remove a tree. This proof is separate from ordinary reclamation;
   * rejection means only that retention cannot prune the lease yet.
   */
  proveWorkspaceReclaim?(leaseId: string): Promise<void>;
  /**
   * Frees what createWorkspace reserved for an ended lease whose workspace the node never recorded
   * as owned, because the node stopped in between. Implemented by a backend that reserves a place
   * apart from the directory, such as a workspace slot. It frees the place only when the workspace
   * is proven empty and no unit uses it, removes nothing but that empty directory, and rejects
   * otherwise. The node asks again later after "unproven" or a rejection, and never again after
   * "freed" or "nothing-reserved".
   */
  reclaimUnusedWorkspace?(leaseId: string): Promise<UnusedWorkspace>;
}

/**
 * A workspace tree move whose helper timed out or was killed before its exit
 * was observed. The rename may still land afterwards, so a measurement taken
 * now proves nothing about where the tree ends up.
 */
export class WorkspaceMoveUnsettled extends Error {
  readonly moveUnsettled = true;
}

export function isMoveUnsettled(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "moveUnsettled" in error &&
    error.moveUnsettled === true
  );
}

/**
 * An adoption refusal that provably changed nothing: no binding was written, no
 * tree was renamed, and no helper can change anything afterwards. The caller may
 * release the donor's claim untainted and provision fresh, because the donor's
 * tree, binding and slot are exactly as this call found them.
 */
export class WorkspaceAdoptionPreChange extends Error {
  readonly adoptionPreChange = true;
}

export function isAdoptionPreChange(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "adoptionPreChange" in error &&
    error.adoptionPreChange === true
  );
}

/**
 * The one-step adoption composed from the two separate steps, for a backend whose adoption
 * cannot share the revalidation's helper process: the adoption runs only after a clean or
 * drift verdict, and its failure is reported with that verdict instead of rejecting.
 */
export async function revalidateThenAdopt(
  revalidate: () => Promise<WorkspaceRevalidation>,
  adopt: () => Promise<string>,
): Promise<WorkspaceAdoptionAttempt> {
  const verdict = await revalidate();
  if (verdict.verdict === "tainted" || verdict.verdict === "unproven")
    return { kind: "refused", verdict };
  try {
    return { kind: "adopted", verdict, workspaceRoot: await adopt() };
  } catch (error) {
    return { kind: "failed", verdict, error };
  }
}

/**
 * Reported when a lease's workspace passed its disk or inode budget, either while a synchronization
 * batch was admitted or while the lease's workload wrote into it. Carries no host or workload text.
 */
export class WorkspaceQuotaBreach extends Error {
  readonly code = "quota";

  constructor() {
    super("Workspace quota exceeded");
    this.name = "WorkspaceQuotaBreach";
  }
}

export function isQuotaBreach(error: unknown): error is WorkspaceQuotaBreach {
  return error instanceof WorkspaceQuotaBreach;
}

export function needsRetirement(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "slot must be retired" || error.message.startsWith("slot must be retired:"))
  );
}

/**
 * A lease creation that failed and whose unit could not be removed. `removeUnit` tries that
 * removal again and resolves only once the unit is proven gone. It never removes a unit that
 * another creation made under the same lease id.
 */
export class UnitRemovalUnproven extends AggregateError {
  readonly removeUnit: () => Promise<void>;

  constructor(startup: unknown, removal: unknown, removeUnit: () => Promise<void>) {
    super([startup, removal], "slot must be retired: failed lease release", { cause: removal });
    this.removeUnit = removeUnit;
  }
}

export function isUnitRemovalUnproven(
  error: unknown,
): error is Pick<UnitRemovalUnproven, "removeUnit"> {
  return (
    typeof error === "object" &&
    error !== null &&
    "removeUnit" in error &&
    typeof error.removeUnit === "function"
  );
}

/** The first backend of the requested flavour whose probe reports it available. */
export async function selectBackend(
  backends: readonly IsolationBackend[],
  flavour: Flavour,
): Promise<IsolationBackend | undefined> {
  for (const backend of backends) {
    if (backend.flavour !== flavour) {
      continue;
    }
    const probe = await backend.probe();
    if (probe.available) {
      return backend;
    }
  }
  return undefined;
}
