import {
  type AdoptLease,
  type Provisioned,
  provisionWithReuse,
  type WorkspaceAdoptDeps,
} from "./workspace-adopt.js";

export type WorkspaceReuse = "off" | "revalidate-only" | "on";

export function parseWorkspaceReuse(value: unknown): WorkspaceReuse {
  if (value === undefined) return "off";
  if (value === "off" || value === "revalidate-only" || value === "on") return value;
  throw new TypeError("Invalid workspace reuse mode");
}

export type { AdoptLease, Provisioned, WorkspaceAdoptDeps };

export async function provisionWorkspace(
  deps: WorkspaceAdoptDeps,
  lease: AdoptLease,
): Promise<Provisioned | undefined> {
  if (deps.reuse !== "off") return await provisionWithReuse(deps, lease);
  const { leaseId } = lease;
  // A failed mkdir is not proof that a pre-existing tree belongs to this grant.
  deps.setOwned(leaseId, false);
  let workspaceRoot: string;
  try {
    workspaceRoot = await deps.createWorkspace(leaseId);
  } catch {
    return undefined;
  }
  deps.setOwned(leaseId, true);
  return { workspaceRoot, origin: "fresh" };
}
