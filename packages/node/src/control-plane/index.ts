import type { ControlPlane, ControlPlaneDependencies } from "./types.js";

import { createNodeLogger } from "../lease-journal.js";
import { LeaseStore } from "../lease-store.js";
import { createControlPlaneWithStore, prepareControlPlane } from "./compose.js";

/**
 * Owns the database and its restart reconciliation. The embedder must not call createAdmission
 * or open another LeaseStore on the same database.
 */
export function createControlPlane(deps: ControlPlaneDependencies): ControlPlane {
  const prepared = prepareControlPlane(deps);
  const logger = createNodeLogger(deps.node, deps.onLog?.bind(deps), deps.onDiagnostic?.bind(deps));
  const store = new LeaseStore(
    deps.databasePath,
    prepared.now,
    deps.liveLeaseIds?.bind(deps),
    (event) => {
      logger.event(event);
    },
  );
  try {
    const { plane } = createControlPlaneWithStore(deps, store, logger, prepared);
    let closing: Promise<void> | undefined;
    return {
      ...plane,
      close: () =>
        (closing ??= plane.close().then(() => {
          store.close();
        })),
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
