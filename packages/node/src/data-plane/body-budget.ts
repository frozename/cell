import { MAX_TRANSFER_BYTES } from "@cell/contract";

const defaultBodyBudgetBytes = 1024 * 1024 * 1024;

// The cap binds every reservation, including a client's first. Its default never falls below
// the largest body a lease may send (or the whole budget, if smaller), so one legitimate
// maximal upload still fits while concurrent bodies from one client stay within a share.
function defaultClientShare(limit: number): number {
  return Math.max(Math.floor(limit / 2), Math.min(limit, MAX_TRANSFER_BYTES));
}

const receiving = new Set<string>();
let reservedBytes = 0;
const reservedByClient = new Map<string, number>();

export function reserveSyncBody(
  leaseId: string,
  clientId: string,
  bytes: number,
  limit = defaultBodyBudgetBytes,
  perClient = defaultClientShare(limit),
): (() => void) | undefined {
  const held = reservedByClient.get(clientId) ?? 0;
  if (receiving.has(leaseId) || !(reservedBytes + bytes <= limit) || !(held + bytes <= perClient))
    return undefined;
  receiving.add(leaseId);
  reservedBytes += bytes;
  reservedByClient.set(clientId, held + bytes);
  return () => {
    reservedBytes -= bytes;
    receiving.delete(leaseId);
    const remaining = (reservedByClient.get(clientId) ?? 0) - bytes;
    if (remaining <= 0) reservedByClient.delete(clientId);
    else reservedByClient.set(clientId, remaining);
  };
}
