import type { Resources } from "@cell/contract";

import type { DependencyBindSources } from "./paths.js";
import type { CommandResult } from "./process.js";

/** What a lease unit is created from, independent of the container engine that creates it. */
export interface UnitCreateSpec {
  readonly container: string;
  readonly image: string;
  readonly workspace: string;
  readonly limits: Resources;
  readonly dependencies?: string;
  readonly dependencyViews?: DependencyBindSources;
  readonly cgroupParent?: string | undefined;
}

/** Each lifecycle step whose failure a dialect words. */
export type UnitStep =
  | "create"
  | "create-volumes"
  | "volume-removal"
  | "start"
  | "restart-stop"
  | "restart-start"
  | "remove";

/**
 * The container-engine side of the lease unit lifecycle: the argv for create, start, restart and
 * remove, and how each one's result reads. The lifecycle keeps the ordering, deadlines, output
 * bounds and lease bookkeeping, so a dialect changes what is run and how its failures read, never
 * when it runs or how many commands a verb spawns.
 */
export interface RuntimeDialect {
  createArgv: (spec: UnitCreateSpec) => string[];
  startArgv: (container: string) => string[];
  /**
   * A restart is a stop and then a start, never the engine's own restart: stopping unmounts the
   * unit's tmpfs volumes and starting mounts them empty, which is what clears scratch on a reap.
   */
  restartArgv: (container: string) => {
    readonly stop: readonly string[];
    readonly start: readonly string[];
  };
  removeArgv: (container: string) => string[];
  /** Whether a failed create of the unit or of its tmpfs volumes means another unit holds the name. */
  nameConflict: (step: "create" | "create-volumes", result: CommandResult) => boolean;
  /** Whether a removal proved the unit gone, including a unit that was already gone. */
  removed: (result: CommandResult) => boolean;
  /** The error for a failed step; without a result, the command never reported one. */
  failure: (step: UnitStep, result?: CommandResult) => Error;
}
