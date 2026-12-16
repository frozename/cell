import type { InflightMove } from "./workspace-reuse-store.js";

import { type Collection, type GcBackend, measureClaim } from "./workspace-gc-shared.js";

/**
 * How long a name stays reserved after a move helper whose exit was never
 * confirmed. The backend bounds every helper by its tree deadline and then
 * kills its process group, so a helper still alive this long after is not
 * expected to rename anything.
 */
export const INFLIGHT_MOVE_GRACE_S = 3600;
/** Expired markers examined per pass. */
const MOVES_PER_PASS = 32;
/** Failed passes after which a marker is reported as stuck on every further failure. */
export const MOVE_STUCK_AFTER = 5;

type Move = InflightMove & { readonly backend: GcBackend | undefined };

/** Whether both paths of the name answered; the caller counts a false answer on the marker. */
async function located({ lease, backend }: Move, input: Collection): Promise<boolean> {
  if (backend?.measureWorkspaceTree === undefined || backend.measureQuarantinedTree === undefined)
    return false;
  const measureRoot = backend.measureWorkspaceTree.bind(backend);
  const measureQuarantine = backend.measureQuarantinedTree.bind(backend);
  const failed = (): void =>
    input.onDiagnostic?.({ kind: "measurement-failed", leaseId: lease.id });
  if ((await measureClaim(() => measureRoot(lease.id), failed)) === undefined) return false;
  return (await measureClaim(() => measureQuarantine(lease.id), failed)) !== undefined;
}

/**
 * Release names reserved by unconfirmed moves once their grace period is over.
 * Both paths of the name are measured first; only when both answer does the
 * marker clear, and the other passes then see whatever landed where it landed.
 * A marker that cannot be located (no backend, a failed measurement) has the
 * failure counted, which moves it behind the others in the next window, and is
 * reported as stuck once the count reaches MOVE_STUCK_AFTER.
 */
export async function collectInflightMoves(input: Collection): Promise<void> {
  const moves = input.reuse.expiredMoves(input.scope.client, INFLIGHT_MOVE_GRACE_S, MOVES_PER_PASS);
  for (const move of moves) {
    if (input.signal.aborted) return;
    const { lease, atS } = move;
    if (await located({ ...move, backend: input.resolveBackend(lease) }, input)) {
      input.reuse.clearMove(lease.id, atS);
    } else if (input.reuse.moveFailed(lease.id, atS) >= MOVE_STUCK_AFTER) {
      input.onDiagnostic?.({ kind: "move-reservation-stuck", leaseId: lease.id });
    }
  }
}
