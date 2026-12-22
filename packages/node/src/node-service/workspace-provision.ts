import { invalidConfiguration } from "../node-service-error.js";
import {
  type AdoptLease,
  type Provisioned,
  provisionFresh,
  provisionWithReuse,
  type WorkspaceAdoptDeps,
} from "./workspace-adopt.js";

export type WorkspaceReuse = "off" | "revalidate-only" | "on";

export function parseWorkspaceReuse(value: unknown): WorkspaceReuse {
  if (value === undefined) return "off";
  if (value === "off" || value === "revalidate-only" || value === "on") return value;
  throw invalidConfiguration("Invalid workspace reuse mode");
}

export type { AdoptLease, Provisioned, WorkspaceAdoptDeps };

export async function provisionWorkspace(
  deps: WorkspaceAdoptDeps,
  lease: AdoptLease,
): Promise<Provisioned | undefined> {
  if (deps.reuse !== "off") return await provisionWithReuse(deps, lease);
  return await provisionFresh(deps, lease.leaseId, lease.slot);
}
