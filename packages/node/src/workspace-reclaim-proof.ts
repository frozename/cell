export const CREATE_RECLAIM_PROOF_TABLE = `CREATE TABLE IF NOT EXISTS workspace_reclaim_proof (
  leaseId TEXT PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,
  atS INTEGER NOT NULL
) STRICT`;

/**
 * A modern ended lease that never acquired workspace ownership. A failed mkdir can leave a
 * foreign tree at the lease's name, so ownership says nothing about whether that path is
 * empty; the artifact sweep never touches the tree either way.
 */
export function neverProvisionedLease(alias: string): string {
  return `${alias}.workspaceOwned = 0 AND ${alias}.limits IS NOT NULL
    AND ${alias}.movedTo IS NULL
    AND NOT EXISTS (SELECT 1 FROM leases AS adoption WHERE adoption.movedTo = ${alias}.id)`;
}

/**
 * Retention's workspace predicate: the tree outcome is terminal (or no owned tree ever
 * existed), and a separate durable row proves the post-end artifact sweep covered every slot
 * the lease can have occupied. The proof never changes the GC receipt itself.
 */
export function workspaceRetentionProof(alias: string): string {
  const anyReceipt = `SELECT 1 FROM workspace_gc AS gc WHERE gc.leaseId = ${alias}.id`;
  return `EXISTS (SELECT 1 FROM workspace_reclaim_proof AS proof WHERE proof.leaseId = ${alias}.id)
    AND (EXISTS (${anyReceipt} AND gc.state IN ('reaped', 'absent'))
      OR (NOT EXISTS (${anyReceipt}) AND ${neverProvisionedLease(alias)}))`;
}
