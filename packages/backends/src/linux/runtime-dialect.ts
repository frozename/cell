import type { Resources, SandboxKind } from "@cell/contract";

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
  /**
   * The lease kind the unit runs, for engine options chosen per kind. A unit that belongs to no
   * lease, such as the probe unit, leaves it out and gets the strictest choice.
   */
  readonly kind?: SandboxKind | undefined;
}

/** Each lifecycle step whose failure a dialect words. */
export type UnitStep =
  | "create"
  | "create-volumes"
  | "volume-removal"
  | "start"
  | "restart-stop"
  | "restart-start"
  | "remove"
  | "probe-create"
  | "probe-create-volumes"
  | "probe-volume-removal"
  | "probe-start";

/** What the backend probe observed of a unit it created, for the dialect that created it to judge. */
export interface UnitObservation {
  /** The engine's inspection record of the unit. */
  readonly inspection: unknown;
  /** `/proc/self/status` as a process inside the unit reads it. */
  readonly status: string;
}

/**
 * The container-engine side of the lease unit lifecycle: the argv for create, start, restart and
 * remove, and how each one's result reads. The lifecycle keeps the ordering, deadlines, output
 * bounds and lease bookkeeping, so a dialect changes what is run and how its failures read, never
 * when it runs or how many commands a verb spawns. A removal spawns one more, the absence check,
 * only when its own result says the unit was missing.
 */
export interface RuntimeDialect {
  /**
   * Puts in place on the host whatever createArgv refers to, and refuses a unit the engine
   * options do not allow yet. It runs no engine command. The probe passes "probe" for its own
   * unit, which is the unit that proves those options.
   */
  prepare: (purpose: "probe" | "unit") => Promise<void>;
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
  /**
   * Whether a failed create of the unit or of its tmpfs volumes means another unit holds the name.
   * For the unit it is asked only about a create the engine refused.
   */
  nameConflict: (step: "create" | "create-volumes", result: CommandResult) => boolean;
  /** Whether a removal's own exit proved the unit gone. */
  removed: (result: CommandResult) => boolean;
  /**
   * Whether a failed removal says the unit was already gone. This reads an error message, so it
   * only decides that the unit's absence is worth checking; `absent` is the proof.
   */
  missing: (result: CommandResult) => boolean;
  /** Asks the engine whether the unit exists, without changing anything. */
  existsArgv: (container: string) => string[];
  /** Whether the answer to `existsArgv` proves the unit absent; anything inconclusive does not. */
  absent: (result: CommandResult) => boolean;
  /** The error for a failed step; without a result, the command never reported one. */
  failure: (step: UnitStep, result?: CommandResult) => Error;
  /**
   * Why a unit created from `spec` does not run with the engine options createArgv asked for;
   * undefined when it does.
   */
  unitProblem: (spec: UnitCreateSpec, observed: UnitObservation) => string | undefined;
  /**
   * Marks the start of a backend probe, whose unit this dialect creates, and returns what records
   * whether that probe passed. Probes overlap and end in any order, so a dialect that holds units
   * back on a probe's verdict is told where each one stands in the order they started.
   */
  probing: () => (passed: boolean) => void;
}
