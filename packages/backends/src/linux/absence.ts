import type { CommandResult } from "./process.js";

/**
 * Whether a `podman container exists` or `podman volume exists` result proves absence. Podman
 * exits 1 for absence, printing nothing, and 125 when it could not check storage; a timeout or
 * any lost or unexpected output is no proof either.
 */
export function provesAbsence(result: CommandResult): boolean {
  return (
    result.code === 1 &&
    !result.timedOut &&
    !result.outputLimitReached &&
    !result.streamsClosedByBound &&
    result.stdout.length === 0 &&
    result.stderr.length === 0
  );
}
