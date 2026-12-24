import type { GitBundleImporter, GitImportResult } from "./git-import.js";

type Importer = Pick<GitBundleImporter, "import">;

export const DEFAULT_GIT_IMPORT_CONCURRENCY = 2;

/**
 * Bounds the `git-in` imports one backend runs at once. An import holds up to its expanded tree
 * in the node process and runs its own container, neither charged to any lease, so the bound is
 * what keeps concurrent imports from exhausting the host. An import past it is refused at once
 * as `unavailable` rather than queued, so a client retries instead of holding a request open.
 */
export class GitImportGate {
  private running = 0;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error("gitImportConcurrency must be a positive integer");
  }

  wrap(importer: Importer): Importer {
    return {
      import: async (head, body, signal): Promise<GitImportResult> => {
        if (this.running >= this.limit) return { ok: false, reason: "unavailable" };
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
