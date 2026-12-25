import { randomBytes } from "node:crypto";

import { hostProcessAlive } from "./exec-env-file.js";
import { type CommandResult, runPodmanProcess, waitWithin } from "./process.js";
import { text } from "./validation.js";

export interface GitImportPodman {
  /** The Podman argv prefix: an absolute binary path and its store options. */
  readonly podman: readonly string[];
  readonly podmanEnv: Readonly<Record<string, string>>;
}

const REMOVE_TIMEOUT_MS = 30_000;
const QUERY_TIMEOUT_MS = 10_000;
/** A stopped client gets SIGKILL after a second, so one still alive past this is stuck. */
const CLIENT_EXIT_WAIT_MS = 5_000;

/** The name records the creating host process, so a sweep can tell owners apart. */
const CONTAINER_NAME = /^cell-git-import-([1-9][0-9]{0,9})-[0-9a-f]{24}$/u;

/** Containers this process created and has not yet seen gone; a sweep never touches them. */
const owned = new Set<string>();

function management(podman: GitImportPodman, argv: readonly string[]): Promise<CommandResult> {
  return runPodmanProcess({
    argv: [...podman.podman, ...argv],
    env: podman.podmanEnv,
    timeoutMs: argv[0] === "rm" ? REMOVE_TIMEOUT_MS : QUERY_TIMEOUT_MS,
    escalateKill: true,
  });
}

/** One import container, from its creation until it is proven gone. */
export class GitImportContainer {
  readonly name: string;
  private readonly podman: GitImportPodman;
  private client: Promise<number> | undefined;
  private removing: Promise<boolean> | undefined;
  private reported = false;

  private constructor(podman: GitImportPodman, name: string) {
    this.podman = podman;
    this.name = name;
  }

  static create(podman: GitImportPodman): GitImportContainer {
    const name = `cell-git-import-${String(process.pid)}-${randomBytes(12).toString("hex")}`;
    owned.add(name);
    return new GitImportContainer(podman, name);
  }

  /**
   * The import containers no live process owns: those of a process that has exited, and those
   * under this process's own id that it did not create. Rejects when the listing fails.
   */
  static async leftovers(podman: GitImportPodman): Promise<GitImportContainer[]> {
    const listed = await management(podman, ["ps", "--all", "--format", "{{.Names}}"]);
    if (listed.code !== 0 || listed.timedOut || listed.outputLimitReached)
      throw new Error("Podman container listing failed");
    return text(listed.stdout)
      .split(/\r?\n/u)
      .filter((name) => {
        const pid = Number(CONTAINER_NAME.exec(name)?.[1]);
        if (Number.isNaN(pid)) return false;
        return pid === process.pid ? !owned.has(name) : !hostProcessAlive(pid);
      })
      .map((name) => new GitImportContainer(podman, name));
  }

  /** Records the client that runs the container; until it exits, it could still create it. */
  readonly trackClient = (exit: Promise<number>): void => {
    this.client = exit;
  };

  /** Whether a client was ever launched, so that a container may exist. */
  get started(): boolean {
    return this.client !== undefined;
  }

  /** Records that the container is gone: `--rm` removed it, or its client never started. */
  gone(): void {
    owned.delete(this.name);
  }

  /** Removes the container and resolves to whether it is proven absent. Never rejects. */
  remove(): Promise<boolean> {
    return (this.removing ??= this.removeAndProve()
      .catch(() => false)
      .then((absent) => {
        this.removing = undefined;
        if (absent) this.gone();
        else this.report();
        return absent;
      }));
  }

  private async removeAndProve(): Promise<boolean> {
    const settled =
      this.client === undefined || (await waitWithin(this.client, CLIENT_EXIT_WAIT_MS));
    // The outcome is not the proof: a removal that failed may have found the container gone.
    await management(this.podman, ["rm", "--force", "--ignore", "--time", "0", this.name]);
    if (!settled) return false;
    const found = await management(this.podman, ["container", "exists", this.name]);
    // Podman uses 1 for absence, printing nothing, and 125 when it could not check storage.
    return (
      found.code === 1 &&
      !found.timedOut &&
      found.stdout.byteLength === 0 &&
      found.stderr.byteLength === 0
    );
  }

  private report(): void {
    if (this.reported) return;
    this.reported = true;
    console.error(`git import container not proven removed: ${this.name}`);
  }
}
