import { randomUUID } from "node:crypto";

import type { InvocationBoundary } from "./invocation-boundary.js";
import type { InvocationPlacement } from "./invocation-state.js";
import type { CommandRequest, CommandResult } from "./process.js";

import { EXEC_WRAPPER } from "./exec-wrapper.js";
import { waitWithin } from "./process.js";
import { text } from "./validation.js";

interface ProbeCommands {
  readonly base: (argv: readonly string[]) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

/** Each probe exec carries its name where a lease's exec carries its metrics marker. */
const BOUNDARY_EXEC = "cell-probe-boundary";
const DELEGATED_EXEC = "cell-probe-delegated";
/** Stays alive in the leaf after the command returns, so the stop has a process to end. */
const SURVIVOR = "sleep 30 </dev/null >/dev/null 2>&1 & printf invocation-ready";

export interface InvocationProbe {
  /** Why no invocation can be gated; commands then run without a cgroup of their own. */
  readonly unavailable?: string;
  /** Why units are left undelegated; a gated command then reports no memory peak. */
  readonly undelegated?: string;
}

interface GatedExec {
  readonly placement: InvocationPlacement;
  /** Whether the placement write settled in time; a failed write rejects instead. */
  readonly settled: boolean;
  /** Whether the placement was verified and the command printed its ready line and exited 0. */
  readonly completed: boolean;
}

/** Runs one command behind the production gate and waits for its placement. */
async function gatedExec(
  commands: ProbeCommands,
  boundary: InvocationBoundary,
  container: string,
  exec: { readonly name: string; readonly payload: string; readonly trial: boolean },
): Promise<GatedExec> {
  const leafName = `invoke-${randomUUID()}`;
  const placement: InvocationPlacement = {
    leafName,
    cancellation: new AbortController(),
    verified: false,
  };
  const client = new AbortController();
  const argv = ["exec", "--user=1000:1000", container, "setsid", "/bin/sh", "-c", EXEC_WRAPPER];
  const result = await commands.run({
    ...commands.base([...argv, "cell-exec", exec.name, leafName, "/bin/sh", "-c", exec.payload]),
    timeoutMs: 6_000,
    signal: client.signal,
    trackExit: (clientExit, clientPid): void => {
      void boundary
        .place({
          container,
          placement,
          clientExit,
          clientPid,
          signal: client.signal,
          assertCurrent: () => undefined,
          trial: exec.trial,
        })
        .catch(() => {
          client.abort();
        });
    },
  });
  const settled = await waitWithin(placement.finished ?? Promise.resolve(), 2_000);
  const completed =
    placement.verified &&
    !result.timedOut &&
    result.code === 0 &&
    text(result.stdout) === "invocation-ready";
  return { placement, settled, completed };
}

/**
 * Why lease units must stay undelegated, checked in the probe's own unit after its gated command
 * delegated it. The unit must in fact be delegated: a kernel whose cgroups have no memory.peak, or
 * a refused delegation, leaves nothing to check, and no further exec runs. A delegated cgroup
 * accepts no process of its own, so a second command then runs behind the gate as a lease's later
 * commands do: its placement write refuses a root outside the unit cgroup and its home, so a
 * runtime that starts an exec anywhere else, or cannot start one, fails here and not in a lease.
 * Last, the command's own cgroup must give the host a memory peak.
 */
async function undelegatedReason(
  commands: ProbeCommands,
  boundary: InvocationBoundary,
  container: string,
): Promise<string | undefined> {
  const delegation = await boundary.delegation(container);
  if (delegation === "no-peak") return "unit cgroup has no memory.peak";
  if (delegation === "refused") return "unit cgroup could not be delegated";
  const exec = { name: DELEGATED_EXEC, payload: "printf invocation-ready", trial: false };
  const later = await gatedExec(commands, boundary, container, exec).catch(() => undefined);
  if (later === undefined || !later.settled || !later.placement.verified)
    return "exec after cgroup delegation was not placed";
  await boundary.usage(later.placement);
  await boundary.reclaimEmpty(later.placement);
  if (!later.completed) return "exec after cgroup delegation did not complete";
  return later.placement.peakBytes === undefined
    ? "invocation cgroup reported no memory peak"
    : undefined;
}

/**
 * Run a harmless command behind the production gate, then prove and remove its leaf. Without the
 * memory peak option that is all. With it, the command's placement delegates the probe unit's
 * cgroup, and the boundary is told to delegate lease units only if `undelegatedReason` finds none
 * against it: the gated command above was placed and stopped before the delegation mattered, and
 * only the memory reading needs it.
 */
export async function probeInvocationBoundary(
  commands: ProbeCommands,
  boundary: InvocationBoundary,
  container: string,
): Promise<InvocationProbe> {
  try {
    await boundary.requirePtraceScope();
    const exec = { name: BOUNDARY_EXEC, payload: SURVIVOR, trial: boundary.memoryPeak };
    const gated = await gatedExec(commands, boundary, container, exec);
    if (!gated.settled) return { unavailable: "gated probe placement did not settle" };
    if (!gated.completed) return { unavailable: "gated probe command did not complete" };
    await boundary.stop(gated.placement);
    if (!boundary.memoryPeak) return {};
    const undelegated = await undelegatedReason(commands, boundary, container);
    boundary.delegateUnits(undelegated === undefined);
    return undelegated === undefined ? {} : { undelegated };
  } catch (error) {
    if (!(error instanceof Error)) return { unavailable: "gated probe failed" };
    const cause = error.cause;
    const reason = cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
    return { unavailable: reason };
  } finally {
    boundary.invalidate(container);
  }
}
