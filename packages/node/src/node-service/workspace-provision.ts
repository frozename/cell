import type { ControlUnitLease } from "../control-plane/types.js";

export type WorkspaceReuse = "off" | "revalidate-only" | "on";

export function parseWorkspaceReuse(value: unknown): WorkspaceReuse {
  if (value === undefined) return "off";
  if (value === "off" || value === "revalidate-only" || value === "on") return value;
  throw new TypeError("Invalid workspace reuse mode");
}

export async function provisionWorkspace(
  deps: {
    readonly createWorkspace: (id: string, slot?: string) => Promise<string>;
    readonly setOwned: (id: string, owned: boolean) => void;
    readonly reuse: WorkspaceReuse;
  },
  lease: Pick<ControlUnitLease, "leaseId" | "slot">,
): Promise<{ readonly workspaceRoot: string; readonly origin: "fresh" } | undefined> {
  const { leaseId } = lease;
  // A failed mkdir is not proof that a pre-existing tree belongs to this grant.
  deps.setOwned(leaseId, false);
  let workspaceRoot: string;
  try {
    workspaceRoot = await deps.createWorkspace(leaseId, lease.slot);
  } catch {
    // The admitted slot can still hold the binding of the previous lease's retained workspace,
    // which the backend drops only once removal proves the tree gone. One retry lets the backend
    // place the workspace in any free slot instead of failing the lease for want of a name; a
    // backend that cannot place it anywhere fails the same way as before.
    try {
      workspaceRoot = await deps.createWorkspace(leaseId);
    } catch {
      return undefined;
    }
  }
  deps.setOwned(leaseId, true);
  // Reuse modes take effect in a later phase; every mode still gets a fresh workspace.
  return { workspaceRoot, origin: "fresh" };
}
