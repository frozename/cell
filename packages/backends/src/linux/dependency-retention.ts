import type { CacheTuple, DependencyCachePublication } from "@cell/executor";

/** Structurally the node service's collection claim. */
export type DependencyRemovalClaim = CacheTuple &
  DependencyCachePublication & {
    readonly claimId: string;
    readonly manifestSha256: string;
  };

/** Cache-relative names, such as `trash/<name>` or `staging/<name>`. */
export interface DependencyResidueReport {
  /** Residue the cache named and owns, old enough to remove. A dry run removes none of it. */
  readonly candidates: readonly string[];
  readonly removed: readonly string[];
  /** Residue of uncertain ownership, too young, or in use by a running fill. */
  readonly preserved: readonly string[];
  readonly failed: readonly string[];
}

export interface DependencyResidueSweep {
  /** Residue changed more recently than this is preserved. */
  readonly minimumAgeS: number;
  readonly dryRun?: boolean;
}

/** The Linux cache's `DependencyRetentionOwner`, with a restart-safe residue sweep. */
export interface LinuxDependencyRetention {
  readonly id: string;
  remove(claim: DependencyRemovalClaim): Promise<"removed" | "unknown">;
  sweep(options: DependencyResidueSweep): Promise<DependencyResidueReport>;
}
