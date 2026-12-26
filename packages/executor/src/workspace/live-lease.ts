import { SyncLeaseInvalid, SyncPreempted } from "./sync-errors.js";
import { reject } from "./sync-input.js";

/** When a live lease expires; throws how it ended for any other, and for an aborted signal. */
export function liveLeaseExpiry(state: unknown, now: number, signal?: AbortSignal): number {
  if (
    typeof state !== "object" ||
    state === null ||
    !("state" in state) ||
    !("expiresAt" in state) ||
    typeof state.expiresAt !== "number" ||
    !Number.isSafeInteger(state.expiresAt) ||
    state.expiresAt < 0 ||
    !Number.isFinite(now) ||
    (state.state !== "active" &&
      state.state !== "released" &&
      state.state !== "expired" &&
      state.state !== "preempted")
  )
    reject();
  if (state.state === "preempted") throw new SyncPreempted();
  if (state.state !== "active" || now >= state.expiresAt || signal?.aborted === true)
    throw new SyncLeaseInvalid();
  return state.expiresAt;
}

/** Settles as `operation` does, or rejects as soon as `signal` aborts. */
export async function untilTermination<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort = (): void => undefined;
  const stopped = new Promise<never>((_resolve, rejectOperation) => {
    abort = (): void => {
      rejectOperation(new SyncLeaseInvalid());
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([operation, stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
