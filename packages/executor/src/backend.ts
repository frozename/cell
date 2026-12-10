import type { Flavour } from "@cell/contract";

import type { IsolationLeaseOptions, IsolationUnit } from "./exec/types.js";

export interface BackendProbe {
  readonly available: boolean;
  readonly detail: string;
}

/** One isolation mechanism. Implementations live in @cell/backends, one directory per host OS. */
export interface IsolationBackend {
  readonly flavour: Flavour;
  probe(): Promise<BackendProbe>;
  /** Required to admit leases. Pending probe-only backends leave this undefined. */
  createLease?(options: IsolationLeaseOptions): Promise<IsolationUnit>;
  /**
   * On recovery, a pending publication makes the workspace unready. The node
   * may end the lease instead of requiring a full resync.
   */
  hasUnfinishedWorkspacePublish?(leaseId: string): Promise<boolean>;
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
