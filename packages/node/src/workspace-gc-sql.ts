import { neverProvisionedLease } from "./workspace-reclaim-proof.js";

// A live or incompletely cleaned legacy unit could still mount any direct child. Until
// those units are gone, no post-migration lease ID proves exclusive ownership either.
// Rows with a grant snapshot are modern: they start unowned before provisioning and
// never run a unit in that state, so their provisioning window must not stall GC.
export const LEGACY_BLOCKER = `EXISTS (
  SELECT 1 FROM leases AS legacy WHERE legacy.workspaceOwned = 0
    AND legacy.limits IS NULL
    AND (legacy.state = 'active' OR legacy.cleanupPending = 1)
    AND NOT EXISTS (SELECT 1 FROM leases AS adoption WHERE adoption.movedTo = legacy.id)
)`;
// A tree whose move helper was never confirmed dead may still be renamed to or
// from these names. No pass measures, claims or settles them until the move
// pass clears the marker after its grace period.
export function noInflightMove(ids: string): string {
  return `NOT EXISTS (SELECT 1 FROM workspace_move AS m WHERE m.leaseId IN (${ids}))`;
}

// A lease that ended before its workspace was recorded as owned, as when the node stopped while it
// provisioned one. No other pass selects it, and what the backend reserved for it would stay.
export const UNUSED = `
  l.state IN ('released', 'expired', 'preempted')
  AND l.cleanupPending = 0 AND l.endedAtS IS NOT NULL
  AND ($client IS NULL OR l.client = $client)
  AND (l.state <> 'preempted' OR l.expiresAtS <= $now)
  AND ${neverProvisionedLease("l")}
  AND ${noInflightMove("l.id")}
  AND NOT ${LEGACY_BLOCKER}
  AND NOT EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = l.id)`;
