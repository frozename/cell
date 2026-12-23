import type { Resources } from "@cell/contract";

import type { CommandRequest, CommandResult } from "./process.js";

import { podmanFailure } from "./process.js";
import { scratchCheckArgv, scratchCheckReason } from "./scratch-check.js";
import { SCRATCH_CHECK_TIMEOUT_MS } from "./unit-restart.js";
import { text } from "./validation.js";

const SCRATCH_CHECK_OUTPUT_MAX_BYTES = 1_048_576;
/** The pause between attempts while a workspace sync holds the unit paused. */
const SCRATCH_CHECK_RETRY_MS = 50;

interface ScratchCheckCommands {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

/**
 * Runs the in-unit scratch check, retrying a refusal from a paused unit until the deadline while
 * `isLatest` says this is still the check of the unit's latest start. Resolves to the reason the
 * mounts are not the bounded tmpfs ones the lease asked for, or undefined. It never rejects.
 */
export async function runScratchCheck(
  commands: ScratchCheckCommands,
  container: string,
  limits: Resources,
  isLatest: () => boolean,
): Promise<string | undefined> {
  const deadline = Date.now() + SCRATCH_CHECK_TIMEOUT_MS;
  try {
    while (isLatest()) {
      const checked = await commands.run(
        commands.base(scratchCheckArgv(container), {
          timeoutMs: Math.max(deadline - Date.now(), 1),
          outputMaxBytes: SCRATCH_CHECK_OUTPUT_MAX_BYTES,
        }),
      );
      if (
        checked.code !== 0 &&
        /state improper|is paused/i.test(text(checked.stderr)) &&
        Date.now() < deadline &&
        isLatest()
      ) {
        await Bun.sleep(SCRATCH_CHECK_RETRY_MS);
        continue;
      }
      return checked.code !== 0 || checked.timedOut || checked.outputLimitReached
        ? podmanFailure("Podman scratch mount check", checked).message
        : scratchCheckReason(text(checked.stdout), limits);
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "Podman scratch mount check failed";
  }
}
