import type { CommandRequest, CommandResult } from "./process.js";

import { waitWithin } from "./process.js";

const CLIENT_EXIT_WAIT_MS = 1_000;
/**
 * The engine exits with 125 when it refuses a create; 126 and 127 are a client the host could not
 * run. Any other failure, such as a signal or a crash, says nothing about the container.
 */
const REFUSED_EXIT_CODES: ReadonlySet<number> = new Set([125, 126, 127]);
/**
 * The codes the client exits with by itself, which it does only once the process it re-executed
 * itself as has ended. A signal or a crash of the client gives no such assurance.
 */
const ORDERLY_EXIT_CODES: ReadonlySet<number> = new Set([0, 1, ...REFUSED_EXIT_CODES]);

/**
 * One run of the engine's create command, and what it proves about the container. The engine has
 * no daemon: only the create's own processes can still make the container appear, so a removal
 * proves the container absent only when it starts after they have ended.
 */
export class UnitCreation {
  private exit: Promise<number> | undefined;
  /**
   * Who still held the client's output when the command returned: nobody, a process other than the
   * client, which had exited, or possibly the client itself, which had not been seen to exit.
   */
  private outputHeldBy: "nobody" | "survivor" | "unknown" = "unknown";
  private refused = false;
  private ended = false;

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
      if (!result.streamsClosedByBound) this.outputHeldBy = "nobody";
      else if (!result.timedOut) this.outputHeldBy = "survivor";
      this.ended = !result.timedOut && !result.streamsClosedByBound;
      this.refused = this.ended && REFUSED_EXIT_CODES.has(result.code);
      return result;
    } catch (error) {
      // The runner exposes the exit as soon as the client exists, so without one none ever did.
      this.refused = this.exit === undefined;
      throw error;
    }
  }

  /**
   * Whether the client exited by its deadline and left no process holding its output. Only then
   * are its exit code and its messages the engine's final word on the create.
   */
  get answered(): boolean {
    return this.ended;
  }

  /** Whether a create that failed may still have made the container, or may yet make it. */
  get ambiguous(): boolean {
    return !this.refused;
  }

  /**
   * Whether no process of the create is left. The rootless client waits for the process it
   * re-executes itself as and passes signals on to it, so an orderly exit ends both. After any
   * other exit that process may live on, and still holds the client's output. A create whose exit
   * was never exposed is never over.
   */
  async over(): Promise<boolean> {
    const { exit } = this;
    if (exit === undefined || this.outputHeldBy === "survivor") return false;
    if (!(await waitWithin(exit, CLIENT_EXIT_WAIT_MS).catch(() => false))) return false;
    return this.outputHeldBy === "nobody" || ORDERLY_EXIT_CODES.has(await exit);
  }
}
