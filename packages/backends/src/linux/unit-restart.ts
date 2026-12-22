import type { InvocationState } from "./invocation-state.js";
import type { CommandRequest, CommandResult } from "./process.js";
import type { ReapTimer } from "./reap-timings.js";

import { podmanFailure, waitWithin } from "./process.js";

interface Management {
  readonly base: (argv: readonly string[], extras: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

const STOP_MS = 2_000;
const START_MS = 5_000;
const CLIENT_EXIT_MS = 2_000;
export const SCRATCH_CHECK_TIMEOUT_MS = 10_000;
// Includes workspace cancellation (6 s), targeted proof and leaf cleanup (2 s each),
// both unit operations, client exit, scratch verification, and handoff slack.
export const INVOCATION_RECOVERY_BUDGET_MS =
  6_000 + 4_000 + STOP_MS + START_MS + CLIENT_EXIT_MS + SCRATCH_CHECK_TIMEOUT_MS + 2_000;

export async function stopUnit(
  management: Management,
  container: string,
  timer?: ReapTimer,
): Promise<void> {
  timer?.mark();
  const stopped = await management.run(
    management.base(["stop", "--time", "0", container], {
      timeoutMs: STOP_MS,
      outputMaxBytes: 4096,
    }),
  );
  timer?.lap("stop");
  if (stopped.code !== 0 || stopped.timedOut)
    throw podmanFailure("Podman stop for lease reaping", stopped);
}

export async function startUnit(
  management: Management,
  container: string,
  timer?: ReapTimer,
): Promise<void> {
  timer?.mark();
  const started = await management.run(
    management.base(["start", container], {
      timeoutMs: START_MS,
      outputMaxBytes: 4096,
    }),
  );
  timer?.lap("start");
  if (started.code !== 0 || started.timedOut)
    throw podmanFailure("Podman start for lease reaping", started);
}

/** A client still starting an exec must not be able to reach the restarted unit. */
export async function awaitInvocationClients(entries: Iterable<InvocationState>): Promise<void> {
  const clients = [...entries].flatMap(({ clientExit }) =>
    clientExit === undefined ? [] : [clientExit],
  );
  if (!(await waitWithin(Promise.all(clients), CLIENT_EXIT_MS)))
    throw new Error("invocation clients did not exit after unit stop");
}
