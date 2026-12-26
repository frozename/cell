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
 * One run of an engine command that creates a container, and what it proves about it. The engine has
 * no daemon: only the create's own processes can still make the container appear, so a removal
 * proves the container absent only when it starts after they have ended.
 */
export class UnitCreation {
  private exit: Promise<number> | undefined;
  /** The end of the client's output; unset while nothing can tell that it ended. */
  private outputEnd: Promise<void> | undefined;
  /** Whether a process other than the client, which had exited, still held its output. */
  private survived = false;
  private refused = false;
  private readonly followOutput: boolean;

  /**
   * `followOutput` keeps reading the output of a client that left another process holding it, so
   * that the creation is over once that process ends; otherwise such a creation is never over.
   */
  constructor(options: { readonly followOutput?: boolean } = {}) {
    this.followOutput = options.followOutput ?? false;
  }

  async run(
    run: (request: CommandRequest) => Promise<CommandResult>,
    request: CommandRequest,
  ): Promise<CommandResult> {
    let followed: Promise<void> | undefined;
    const trackOutputEnd = (ended: Promise<void>): void => {
      followed = ended;
    };
    try {
      const result = await run({
        ...request,
        trackExit: (exit, pid): void => {
          this.exit = exit;
          request.trackExit?.(exit, pid);
        },
        ...(this.followOutput ? { trackOutputEnd } : {}),
      });
      if (!result.timedOut) this.exit ??= Promise.resolve(result.code);
      this.outputEnd = result.streamsClosedByBound ? followed : Promise.resolve();
      this.survived = result.streamsClosedByBound && !result.timedOut;
      // An exit code is the engine's final word only from a client that exited by its deadline and
      // left no process holding its output.
      const ended = !result.timedOut && !result.streamsClosedByBound;
      this.refused = ended && REFUSED_EXIT_CODES.has(result.code);
      return result;
    } catch (error) {
      // The runner exposes the exit as soon as the client exists, so without one none ever did.
      this.refused = this.exit === undefined;
      throw error;
    }
  }

  /** Whether a client was ever launched, so that a container may exist. */
  get started(): boolean {
    return this.exit !== undefined;
  }

  /** Whether a create that failed may still have made the container, or may yet make it. */
  get ambiguous(): boolean {
    return !this.refused;
  }

  /**
   * Whether no process of the create is left. The rootless client waits for the process it
   * re-executes itself as and passes signals on to it, so an orderly exit ends both. After any
   * other exit that process may live on, and still holds the client's output. A create whose exit
   * was never exposed is never over. Waits up to `waitMs` for the exit, and as long again for the
   * output to end.
   */
  async over(waitMs = CLIENT_EXIT_WAIT_MS): Promise<boolean> {
    const { exit } = this;
    if (exit === undefined) return false;
    if (!(await waitWithin(exit, waitMs).catch(() => false))) return false;
    if (!this.survived && ORDERLY_EXIT_CODES.has(await exit)) return true;
    return this.outputEnd !== undefined && (await waitWithin(this.outputEnd, waitMs));
  }
}
