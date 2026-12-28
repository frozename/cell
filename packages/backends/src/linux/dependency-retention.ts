import type { CacheTuple, DependencyCachePublication } from "@cell/executor";
import type { Dirent } from "node:fs";

import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { BackendConfigError } from "./backend-config-error.js";
import { confinedIO, type DependencyCache } from "./dependency-cache.js";
import { missing } from "./dependency-inputs.js";
import { confinedPath } from "./validation.js";

/** Structurally the node service's collection claim. */
export type DependencyRemovalClaim = CacheTuple &
  DependencyCachePublication & {
    readonly claimId: string;
    readonly manifestSha256: string;
  };

type EntryAddress = Pick<CacheTuple, "namespace" | "cacheKey">;

/** Structurally the node service's unrecorded entry. Its size is the one the caps count. */
export type UnrecordedDependencyEntry = EntryAddress &
  Pick<DependencyRemovalClaim, "generation" | "manifestSha256"> & {
    readonly bytes: number;
    readonly inodes: number;
    readonly publishedAtS: number;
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
  /**
   * The entries on disk that `accounted` does not know, for the caller to record. It leaves out an
   * entry that is being published, is out of use, is mounted in any container or cannot be read,
   * and finds none when the mounts cannot be listed. It changes nothing.
   */
  unrecorded(
    accounted: (address: EntryAddress) => boolean,
  ): Promise<readonly UnrecordedDependencyEntry[]>;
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
const addressPart = /^[0-9a-f]{64}$/u;

function generationOf({ dev, ino }: Generation): string {
  return `linux-v1:${String(dev)}:${String(ino)}`;
}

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
  private readonly mountedSources: () => Promise<readonly string[]>;

  /**
   * `unitsListed` reports whether any fetch unit or lease unit is listed, in any state, and
   * `mountedSources` the host paths mounted in any of them.
   */
  constructor(
    cache: DependencyCache,
    id: string,
    serviceUid: number,
    unitsListed: () => Promise<UnitsListed>,
    mountedSources: () => Promise<readonly string[]>,
  ) {
    this.cache = cache;
    this.id = id;
    this.serviceUid = BigInt(serviceUid);
    this.unitsListed = unitsListed;
    this.mountedSources = mountedSources;
  }

  async remove(claim: DependencyRemovalClaim): Promise<"removed" | "unknown"> {
    const generation = parseGeneration(claim.generation);
    if (claim.owner !== this.id || generation === undefined) return "unknown";
    const { manifestSha256 } = claim;
    const entry = await this.cache.entryPath(claim);
    if (!this.cache.isSettled(entry)) return "unknown";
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

  async unrecorded(
    accounted: (address: EntryAddress) => boolean,
  ): Promise<readonly UnrecordedDependencyEntry[]> {
    const unknown = (await this.addresses()).filter((address) => !accounted(address));
    if (unknown.length === 0) return [];
    let mounted: readonly string[];
    try {
      mounted = await this.mountedSources();
    } catch {
      console.error("Dependency entries without a record were left: mounts could not be listed");
      return [];
    }
    const found: UnrecordedDependencyEntry[] = [];
    for (const address of unknown) {
      const entry = await this.describe(address, mounted);
      if (entry !== undefined) found.push(entry);
    }
    return found;
  }

  /** Every address the cache has a directory for. */
  private async addresses(): Promise<EntryAddress[]> {
    const { root, entries } = await this.cache.locations();
    const list = async (path: string): Promise<string[]> =>
      (
        await confinedIO<Promise<Dirent[]>, [{ withFileTypes: true }]>(root, path, readdir, {
          withFileTypes: true,
        })
      )
        .filter((child) => child.isDirectory() && addressPart.test(child.name))
        .map(({ name }) => name)
        .sort();
    const addresses: EntryAddress[] = [];
    for (const namespace of await list(entries))
      for (const cacheKey of await list(join(entries, namespace)))
        addresses.push({ namespace, cacheKey });
    return addresses;
  }

  private async describe(
    address: EntryAddress,
    mounted: readonly string[],
  ): Promise<UnrecordedDependencyEntry | undefined> {
    const path = await this.cache.entryPath(address);
    if (
      !this.cache.isSettled(path) ||
      mounted.some((source) => source === path || confinedPath(source, path))
    )
      return undefined;
    try {
      const info = await this.cache.identity(path);
      const manifestSha256 = await this.cache.manifestDigest(path);
      if (!info.isDirectory() || info.uid !== this.serviceUid || manifestSha256 === undefined)
        throw new Error("not a published entry");
      const usage = await this.cache.treeUsage(path);
      // A rename changes the entry's own times last, so this is when it was published.
      const publishedAtS = Math.ceil(Number(info.ctimeMs) / 1000);
      return { ...address, ...usage, manifestSha256, publishedAtS, generation: generationOf(info) };
    } catch (error) {
      if (!missing(error))
        console.error("A dependency entry without a record was left: it could not be read");
      return undefined;
    }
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
