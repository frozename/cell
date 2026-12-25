import type { CommandRequest, CommandResult } from "./process.js";

import { waitWithin } from "./process.js";

const CLIENT_EXIT_WAIT_MS = 1_000;
const KILLED_EXIT_CODE = 137;
/**
 * The engine exits with 125 when it refuses a create; 126 and 127 are a client the host could not
 * run. Any other failure, such as a signal or a crash, says nothing about the container.
 */
const REFUSED_EXIT_CODES: ReadonlySet<number> = new Set([125, 126, 127]);

/** Whether a rejection means that the client process never started. */
function spawnFailed(error: unknown): boolean {
  return error instanceof Error && "syscall" in error && error.syscall === "posix_spawn";
}

/**
 * One run of the engine's create command, and what it proves about the container. The engine has
 * no daemon: only the create's own processes can still make the container appear, so a removal
 * proves the container absent only when it starts after they have ended.
 */
export class UnitCreation {
  private exit: Promise<number> | undefined;
  /** Whether a process still held the client's output when the command returned. */
  private outputHeld = true;
  private refused = false;

  async run(
    run: (request: CommandRequest) => Promise<CommandResult>,
    request: CommandRequest,
  ): Promise<CommandResult> {
    try {
      const result = await run({
        ...request,
        trackExit: (exit, pid): void => {
          this.exit = exit;
          request.trackExit?.(exit, pid);
        },
      });
      if (!result.timedOut) this.exit ??= Promise.resolve(result.code);
      this.outputHeld = result.streamsClosedByBound;
      this.refused = !result.timedOut && REFUSED_EXIT_CODES.has(result.code);
      return result;
    } catch (error) {
      this.refused = this.exit === undefined && spawnFailed(error);
      throw error;
    }
  }

  /** Whether a create that failed may still have made the container, or may yet make it. */
  get ambiguous(): boolean {
    return !this.refused;
  }

  /**
   * Whether no process of the create is left. The rootless client waits for the process it
   * re-executes itself as and passes signals on to it, so its exit ends both, unless it was
   * killed outright: the other process may then live on, and still holds the client's output. A
   * create whose exit was never exposed is never over.
   */
  async over(): Promise<boolean> {
    const { exit } = this;
    if (exit === undefined) return false;
    if (!(await waitWithin(exit, CLIENT_EXIT_WAIT_MS).catch(() => false))) return false;
    return !this.outputHeld || (await exit) !== KILLED_EXIT_CODE;
  }
}
