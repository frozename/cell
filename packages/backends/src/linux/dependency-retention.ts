import type { CacheTuple, DependencyCachePublication } from "@cell/executor";

import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { BackendConfigError } from "./backend-config-error.js";
import { confinedIO, type DependencyCache } from "./dependency-cache.js";
import { missing } from "./dependency-inputs.js";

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

interface Generation {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface UnitsListed {
  readonly fetch: boolean;
  readonly lease: boolean;
}

type Ownership = "absent" | "ours" | "other" | "uncertain";

const residueName = /^[0-9a-f]{32}$/u;

function parseGeneration(value: string): Generation | undefined {
  const match = /^linux-v1:(\d{1,20}):(\d{1,20})$/u.exec(value);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { dev: BigInt(match[1]), ino: BigInt(match[2]) };
}

export function retentionOwnerId(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,128}$/u.test(value))
    throw new BackendConfigError("INVALID_OPTION", "Invalid dependency retention owner");
  return value;
}

async function absentAsUndefined<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function sweepCutoffMs(minimumAgeS: number): number {
  if (!Number.isSafeInteger(minimumAgeS) || minimumAgeS < 0)
    throw new Error("Dependency residue sweep minimum age must be a nonnegative integer");
  return Date.now() - minimumAgeS * 1000;
}

export class LinuxRetention implements LinuxDependencyRetention {
  readonly id: string;
  private readonly cache: DependencyCache;
  private readonly serviceUid: bigint;

  private readonly unitsListed: () => Promise<UnitsListed>;

  /** `unitsListed` reports whether any fetch unit or lease unit is listed, in any state. */
  constructor(
    cache: DependencyCache,
    id: string,
    serviceUid: number,
    unitsListed: () => Promise<UnitsListed>,
  ) {
    this.cache = cache;
    this.id = id;
    this.serviceUid = BigInt(serviceUid);
    this.unitsListed = unitsListed;
  }

  async remove(claim: DependencyRemovalClaim): Promise<"removed" | "unknown"> {
    const generation = parseGeneration(claim.generation);
    if (claim.owner !== this.id || generation === undefined) return "unknown";
    const { manifestSha256 } = claim;
    const entry = await this.cache.entryPath(claim);
    const placed = await this.ownership(entry, generation, manifestSha256, false);
    if (placed === "uncertain") return "unknown";
    if (placed === "ours") {
      await this.cache.discard(claim);
      if ((await this.ownership(entry, generation, manifestSha256, false)) === "ours")
        return "unknown";
    }
    // A move to trash keeps the inode, so an interrupted attempt is found again after a restart.
    const { trash } = await this.cache.locations();
    for (const name of await this.names(trash)) {
      const path = join(trash, name);
      const found = await this.ownership(path, generation, manifestSha256, true);
      if (found === "uncertain") return "unknown";
      if (found === "ours" && !(await this.removeTrashed(path, generation, manifestSha256)))
        return "unknown";
    }
    await absentAsUndefined(this.cache.syncDirectory(dirname(entry)));
    await this.cache.syncDirectory(trash);
    return "removed";
  }

  async sweep({
    minimumAgeS,
    dryRun = false,
  }: DependencyResidueSweep): Promise<DependencyResidueReport> {
    const cutoffMs = sweepCutoffMs(minimumAgeS);
    const { staging, trash } = await this.cache.locations();
    const report: Record<keyof DependencyResidueReport, string[]> = {
      candidates: [],
      removed: [],
      preserved: [],
      failed: [],
    };
    // A listed fetch unit may still have staging mounted until reclaimOrphanedUnits proves it gone,
    // and a listed lease unit may still have a replaced or discarded entry in trash bind-mounted.
    const listed = await this.unitsListed().catch(() => ({ fetch: true, lease: true }));
    for (const [kind, parent, spared] of [
      ["staging", staging, listed.fetch],
      ["trash", trash, listed.lease],
    ] as const) {
      const sweep = { kind, parent, cutoffMs, dryRun, spared };
      if (await this.sweepParent(sweep, report)) await this.cache.syncDirectory(parent);
    }
    return report;
  }

  /** Whether anything under `parent` was removed. */
  private async sweepParent(
    sweep: {
      readonly kind: "staging" | "trash";
      readonly parent: string;
      readonly cutoffMs: number;
      readonly dryRun: boolean;
      readonly spared: boolean;
    },
    report: Record<keyof DependencyResidueReport, string[]>,
  ): Promise<boolean> {
    const { kind, parent, cutoffMs, dryRun, spared } = sweep;
    let changed = false;
    for (const name of await this.names(parent, true)) {
      const path = join(parent, name);
      const label = `${kind}/${name}`;
      const outcome =
        !spared && (await this.reclaimable(path, name, cutoffMs))
          ? await this.reclaim(kind, path, dryRun)
          : "preserved";
      if (outcome !== "preserved") report.candidates.push(label);
      if (outcome !== "candidates") report[outcome].push(label);
      changed ||= outcome === "removed";
    }
    return changed;
  }

  private async reclaim(
    kind: "staging" | "trash",
    path: string,
    dryRun: boolean,
  ): Promise<"candidates" | "removed" | "failed"> {
    if (dryRun) return "candidates";
    try {
      await (kind === "staging" ? this.cache.removeStage(path) : this.cache.removeTrash(path));
      return "removed";
    } catch {
      return "failed";
    }
  }

  private async names(parent: string, all = false): Promise<string[]> {
    const { root } = await this.cache.locations();
    const names = await confinedIO<Promise<string[]>, []>(root, parent, readdir);
    return names.filter((name) => all || residueName.test(name)).sort();
  }

  private async reclaimable(path: string, name: string, cutoffMs: number): Promise<boolean> {
    if (!residueName.test(name) || this.cache.isLive(path)) return false;
    const info = await absentAsUndefined(this.cache.identity(path));
    return (
      info !== undefined &&
      info.isDirectory() &&
      info.uid === this.serviceUid &&
      Number(info.ctimeMs) <= cutoffMs
    );
  }

  private async ownership(
    path: string,
    generation: Generation,
    manifestSha256: string,
    partial: boolean,
  ): Promise<Ownership> {
    const info = await absentAsUndefined(this.cache.identity(path));
    if (info === undefined) return "absent";
    if (info.ino !== generation.ino) return "other";
    // A remount can renumber the device, so the same inode on another device may be the same tree.
    if (info.dev !== generation.dev) return "uncertain";
    if (!info.isDirectory() || info.uid !== this.serviceUid) return "uncertain";
    const digest = await absentAsUndefined(this.cache.manifestDigest(path));
    if (digest !== undefined) return digest === manifestSha256 ? "ours" : "uncertain";
    // The manifest goes missing when a concurrent collector moves or removes the tree first.
    const again = await absentAsUndefined(this.cache.identity(path));
    if (again?.ino !== generation.ino || again.dev !== generation.dev) return "absent";
    return partial ? "ours" : "uncertain";
  }

  private async removeTrashed(
    path: string,
    generation: Generation,
    manifestSha256: string,
  ): Promise<boolean> {
    try {
      await this.cache.removeTrash(path);
    } catch {
      // A concurrent collector can win the removal; the check below decides.
    }
    const left = await this.ownership(path, generation, manifestSha256, true);
    return left === "absent" || left === "other";
  }
}
