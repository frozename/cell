import { MAX_TRANSFER_BYTES } from "@cell/contract";
import { maxArchiveMemoryBytes } from "@cell/executor";

/** The largest body a lease may send, and the memory of the entries of the fullest archive. */
const largestApplyBytes = MAX_TRANSFER_BYTES + maxArchiveMemoryBytes;
/** Two clients can each hold the largest apply at once. */
export const defaultBodyBudgetBytes = 2 * largestApplyBytes;

// The cap binds every reservation, including a client's first. Its default never falls below
// the largest apply a lease may send (or the whole budget, if smaller), so one legitimate
// maximal upload still fits while concurrent bodies from one client stay within a share.
function defaultClientShare(limit: number): number {
  return Math.max(Math.floor(limit / 2), Math.min(limit, largestApplyBytes));
}

/** What a lease's open request holds: its body and entries, and supplied bytes not taken over. */
interface Receiving {
  own: number;
  supplied: number;
}

const receiving = new Map<string, Receiving>();
let reservedBytes = 0;
const reservedByClient = new Map<string, number>();

function reserve(clientId: string, bytes: number, limit: number, perClient: number): boolean {
  const held = reservedByClient.get(clientId) ?? 0;
  if (!(reservedBytes + bytes <= limit) || !(held + bytes <= perClient)) return false;
  reservedBytes += bytes;
  reservedByClient.set(clientId, held + bytes);
  return true;
}

function free(clientId: string, bytes: number): void {
  reservedBytes -= bytes;
  const remaining = (reservedByClient.get(clientId) ?? 0) - bytes;
  if (remaining <= 0) reservedByClient.delete(clientId);
  else reservedByClient.set(clientId, remaining);
}

/**
 * Reserves a request's body and the `supplied` bytes its apply will read from the content store,
 * both or neither, so that no apply waits with one of them for the other.
 */
export function reserveSyncBody(
  leaseId: string,
  clientId: string,
  bytes: number,
  limit = defaultBodyBudgetBytes,
  perClient = defaultClientShare(limit),
  supplied = 0,
): (() => void) | undefined {
  if (receiving.has(leaseId) || !reserve(clientId, bytes + supplied, limit, perClient))
    return undefined;
  const request: Receiving = { own: bytes, supplied };
  receiving.set(leaseId, request);
  return () => {
    receiving.delete(leaseId);
    free(clientId, request.own + request.supplied);
  };
}

/**
 * Adds the memory of an archive's entries to what the lease's open request holds. It never waits
 * for room, and a refusal ends the request: all it holds is given back within this call, so of
 * requests that do not fit together the others go on.
 */
export function reserveEntries(
  leaseId: string,
  clientId: string,
  bytes: number,
  limit = defaultBodyBudgetBytes,
  perClient = defaultClientShare(limit),
): boolean {
  const request = receiving.get(leaseId);
  if (request === undefined) return false;
  if (reserve(clientId, bytes, limit, perClient)) {
    request.own += bytes;
    return true;
  }
  free(clientId, request.own + request.supplied);
  request.own = 0;
  request.supplied = 0;
  return false;
}

/**
 * Reserves the bytes an apply is about to read from the content store against the same budgets.
 * What the lease's open request reserved for them passes to the caller, who may hold it after the
 * request has ended. The returned call is idempotent.
 */
export function reserveSupplied(
  leaseId: string,
  clientId: string,
  bytes: number,
  limit = defaultBodyBudgetBytes,
  perClient = defaultClientShare(limit),
): (() => void) | undefined {
  const request = receiving.get(leaseId);
  if (request !== undefined && request.supplied >= bytes) request.supplied -= bytes;
  else if (!reserve(clientId, bytes, limit, perClient)) return undefined;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    free(clientId, bytes);
  };
}
