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

/** Names the probe's second exec in its argv; the shell's `:` ignores it. */
const DELEGATED_EXEC = ": cell-probe-delegated";

/**
 * Run a harmless command behind the production gate, then prove and remove its leaf. The placement
 * delegates the unit's cgroup, which then accepts no process of its own, so a second exec shows
 * that the runtime still starts one there: a runtime that cannot would fail every exec after a
 * lease's first.
 */
export async function probeInvocationBoundary(
  commands: ProbeCommands,
  boundary: InvocationBoundary,
  container: string,
): Promise<string | undefined> {
  const leafName = `invoke-${randomUUID()}`;
  const placement: InvocationPlacement = {
    leafName,
    cancellation: new AbortController(),
    verified: false,
  };
  const client = new AbortController();
  try {
    await boundary.requirePtraceScope();
    const result = await commands.run({
      ...commands.base([
        "exec",
        "--user=1000:1000",
        container,
        "setsid",
        "/bin/sh",
        "-c",
        EXEC_WRAPPER,
        "cell-exec",
        "cell-probe-boundary",
        leafName,
        "/bin/sh",
        "-c",
        "sleep 30 </dev/null >/dev/null 2>&1 & printf invocation-ready",
      ]),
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
          })
          .catch(() => {
            client.abort();
          });
      },
    });
    if (!(await waitWithin(placement.finished ?? Promise.resolve(), 2_000)))
      return "gated probe placement did not settle";
    if (
      !placement.verified ||
      result.timedOut ||
      result.code !== 0 ||
      text(result.stdout) !== "invocation-ready"
    )
      return "gated probe command did not complete";
    await boundary.stop(placement);
    const later = await commands.run({
      ...commands.base(["exec", "--user=1000:1000", container, "/bin/sh", "-c", DELEGATED_EXEC]),
      timeoutMs: 6_000,
    });
    if (later.timedOut || later.code !== 0) return "exec after cgroup delegation did not complete";
    return undefined;
  } catch (error) {
    if (!(error instanceof Error)) return "gated probe failed";
    const cause = error.cause;
    return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
  } finally {
    boundary.invalidate(container);
  }
}
