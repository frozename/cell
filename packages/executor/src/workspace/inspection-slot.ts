/**
 * Runs one workspace inspection, and the use of its rows, once there is a slot for it. Rejects
 * without running it when `signal` aborts first.
 */
export type InspectionSlot = <T>(signal: AbortSignal, inspect: () => Promise<T>) => Promise<T>;

/** For an embedder that bounds no inspections. */
export function unboundedInspection<T>(
  _signal: AbortSignal,
  inspect: () => Promise<T>,
): Promise<T> {
  return inspect();
}
