import type { UnitEngine } from "./podman-dialect.js";

import { GitImportContainer, type GitImportPodman } from "./git-import-container.js";
import { GitBundleImporter, type GitImporterOptions, type GitImportResult } from "./git-import.js";

type Importer = Pick<GitBundleImporter, "import">;

export const DEFAULT_GIT_IMPORT_CONCURRENCY = 2;

/**
 * Builds every `git-in` importer of one backend, so that each runs its container under the
 * backend's engine options, and bounds the imports the backend runs at once. An import holds up
 * to its expanded tree in the node process and runs its own container, neither charged to any
 * lease, so the bound is what keeps concurrent imports from exhausting the host. An import past
 * it is refused at once as `unavailable` rather than queued, so a client retries instead of
 * holding a request open.
 *
 * An import whose container is not proven removed keeps its slot, because that container may
 * still run. Each later import starts another attempt to remove it, and the slot is free again
 * once the container is proven gone.
 */
export class GitImportGate {
  private running = 0;
  private readonly unproven = new Map<string, GitImportContainer>();
  private swept = false;
  private readonly limit: number;
  private readonly engine: UnitEngine | undefined;

  constructor(limit: number, engine?: UnitEngine) {
    this.limit = limit;
    this.engine = engine;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("gitImportConcurrency must be a positive integer");
  }

  importer(options: Omit<GitImporterOptions, "engine" | "onUnproven">): Importer {
    return this.wrap(
      new GitBundleImporter({
        ...options,
        engine: this.engine,
        onUnproven: (container): void => {
          this.unproven.set(container.name, container);
        },
      }),
    );
  }

  /**
   * Finds the import containers an earlier node process left behind and starts removing them;
   * each holds a slot until it is gone. Runs once: only a failed listing, which is logged, is
   * tried again by the next call. Containers of another live process are left alone.
   */
  async sweep(podman: GitImportPodman): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    try {
      for (const container of await GitImportContainer.leftovers(podman))
        this.unproven.set(container.name, container);
    } catch (error) {
      this.swept = false;
      const reason = error instanceof Error ? error.message : "unknown failure";
      console.error(`git import container sweep failed: ${reason}`);
    }
    this.retryRemovals();
  }

  private retryRemovals(): void {
    for (const [name, container] of this.unproven)
      void container.remove().then((absent) => {
        if (absent) this.unproven.delete(name);
      });
  }

  private wrap(importer: Importer): Importer {
    return {
      import: async (head, body, signal): Promise<GitImportResult> => {
        this.retryRemovals();
        if (this.running + this.unproven.size >= this.limit)
          return { ok: false, reason: "unavailable" };
        this.running += 1;
        try {
          return await importer.import(head, body, signal);
        } finally {
          this.running -= 1;
        }
      },
    };
  }
}
