import type { Resources } from "@cell/contract";

import type { CommandRequest, CommandResult } from "./process.js";
import type { ScratchOutcome } from "./scratch-check.js";

import { podmanFailure, waitWithin } from "./process.js";
import { scratchCheckArgv, scratchCheckReason } from "./scratch-check.js";
import { SCRATCH_CHECK_TIMEOUT_MS } from "./unit-restart.js";
import { text } from "./validation.js";

const SCRATCH_CHECK_OUTPUT_MAX_BYTES = 1_048_576;
/** The pause between attempts while a workspace sync holds the unit paused. */
const SCRATCH_CHECK_RETRY_MS = 50;
/**
 * How long a removal waits for the execs of a superseded check to exit: past the 1 s grace after
 * which an exec that ignores SIGTERM gets SIGKILL, plus a second for that exit to be observed.
 */
const SCRATCH_SUPERSEDE_WAIT_MS = 2_000;

interface ScratchCheckCommands {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

/** One check in flight: the abort that supersedes it and the exit of every exec it launched. */
interface ScratchCheckRun {
  readonly abort: AbortController;
  readonly exits: Promise<number>[];
}

function verdict(checked: CommandResult, limits: Resources): ScratchOutcome {
  const reason =
    checked.code !== 0 || checked.timedOut || checked.outputLimitReached
      ? podmanFailure("Podman scratch mount check", checked).message
      : scratchCheckReason(text(checked.stdout), limits);
  return reason === undefined ? { outcome: "ok" } : { outcome: "failed", reason };
}

function refusedWhilePaused(checked: CommandResult): boolean {
  return checked.code !== 0 && /state improper|is paused/i.test(text(checked.stderr));
}

/**
 * Runs the in-unit scratch check, retrying a refusal from a paused unit until the deadline while
 * `isLatest` says this is still the check of the unit's latest start. A check that stops being
 * the latest, or is aborted, is superseded: an aborted exec's result is no verdict. Never rejects.
 */
async function runScratchCheck(
  commands: ScratchCheckCommands,
  container: string,
  limits: Resources,
  isLatest: () => boolean,
  { abort: { signal }, exits }: ScratchCheckRun,
): Promise<ScratchOutcome> {
  const deadline = Date.now() + SCRATCH_CHECK_TIMEOUT_MS;
  const current = (): boolean => isLatest() && !signal.aborted;
  try {
    while (current()) {
      const checked = await commands.run(
        commands.base(scratchCheckArgv(container), {
          timeoutMs: Math.max(deadline - Date.now(), 1),
          outputMaxBytes: SCRATCH_CHECK_OUTPUT_MAX_BYTES,
          signal,
          escalateKill: true,
          trackExit: (exit): void => {
            exits.push(exit);
          },
        }),
      );
      if (signal.aborted) break;
      if (!refusedWhilePaused(checked) || Date.now() >= deadline || !current())
        return verdict(checked, limits);
      await Bun.sleep(SCRATCH_CHECK_RETRY_MS);
    }
    return { outcome: "superseded" };
  } catch (error) {
    if (signal.aborted) return { outcome: "superseded" };
    const reason = error instanceof Error ? error.message : "Podman scratch mount check failed";
    return { outcome: "failed", reason };
  }
}

/** The scratch checks in flight for each unit, so a removal can supersede them first. */
export class ScratchChecks {
  private readonly commands: ScratchCheckCommands;
  private readonly inFlight = new Map<string, Set<ScratchCheckRun>>();
  /** The removals of each unit between `supersede` and the settling of their `podman rm`. */
  private readonly removals = new Map<string, number>();

  constructor(commands: ScratchCheckCommands) {
    this.commands = commands;
  }

  /**
   * Runs one scratch check of the unit, which `supersede` can stop while it is in flight. A start
   * outside the teardown queue can land while the unit is being removed; its check is superseded
   * at once, since an exec it launched would race `podman rm`.
   */
  async check(
    container: string,
    limits: Resources,
    isLatest: () => boolean,
  ): Promise<ScratchOutcome> {
    if (this.removals.has(container)) return { outcome: "superseded" };
    const run: ScratchCheckRun = { abort: new AbortController(), exits: [] };
    const runs = this.inFlight.get(container) ?? new Set<ScratchCheckRun>();
    runs.add(run);
    this.inFlight.set(container, runs);
    try {
      return await runScratchCheck(this.commands, container, limits, isLatest, run);
    } finally {
      runs.delete(run);
      if (runs.size === 0 && this.inFlight.get(container) === runs) this.inFlight.delete(container);
    }
  }

  /**
   * Begins a removal of the unit: no check starts in it until `removalSettled`, and the checks in
   * flight are stopped while this waits, up to SCRATCH_SUPERSEDE_WAIT_MS, for every exec they
   * launched to exit, so `podman rm` never races one: Podman keeps an exec whose unit is removed
   * waiting about 5 s for an exit file that never appears. Past the bound the removal goes ahead
   * and says so; SIGKILL has been sent by then, and removing the unit clears what is left.
   */
  async supersede(container: string): Promise<void> {
    this.removals.set(container, (this.removals.get(container) ?? 0) + 1);
    const runs = [...(this.inFlight.get(container) ?? [])];
    if (runs.length === 0) return;
    for (const { abort } of runs) abort.abort();
    const exits = runs.flatMap(({ exits: launched }) => launched);
    const exited = await waitWithin(Promise.allSettled(exits), SCRATCH_SUPERSEDE_WAIT_MS);
    // Every check in flight was among these, since none starts during a removal. One whose run
    // never settles would otherwise stay registered and hold each later removal of the unit.
    this.inFlight.delete(container);
    if (!exited)
      console.error(
        `a superseded scratch check exec did not exit within ${String(SCRATCH_SUPERSEDE_WAIT_MS)} ms; removing its unit anyway`,
      );
  }

  /** Ends a removal `supersede` began, once its `podman rm` has settled, whether or not it worked. */
  removalSettled(container: string): void {
    const removals = (this.removals.get(container) ?? 0) - 1;
    if (removals > 0) this.removals.set(container, removals);
    else this.removals.delete(container);
  }
}
