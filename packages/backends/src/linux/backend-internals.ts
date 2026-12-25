import type { ScheduleEnvSweep } from "./exec-env-file.js";
import type { HelperRuntime } from "./helper-launcher.js";
import type { InvocationCgroupOptions } from "./invocation-cgroup.js";
import type { LeafTimings } from "./leaf-timings.js";
import type { CommandRequest, CommandResult } from "./process.js";
import type { RuntimeDialect } from "./runtime-dialect.js";
import type { StorageProber } from "./storage-limit.js";
import type { MoveRunner } from "./workspace-move-process.js";

/** Collaborators a test replaces; `LinuxBackendOptions` are the options an embedder sets. */
export interface LinuxBackendInternals {
  readonly invocationGateSupported?: boolean;
  readonly invocationProc?: Pick<InvocationCgroupOptions, "readText" | "listProc" | "listDir">;
  readonly helperRuntime?: HelperRuntime;
  /** Replaces the leaf timings CELL_LEAF_TIMINGS selects. */
  readonly leafTimings?: LeafTimings | undefined;
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
  /** Runs tree move helpers; defaults to a process-group runner unless `run` is injected. */
  readonly runMove?: MoveRunner;
  readonly storageProber?: StorageProber;
  readonly scheduleEnvSweep?: ScheduleEnvSweep;
  /**
   * Replaces the container engine dialect the lease lifecycle and the probe would get from the
   * backend's options. Fetch units and git-in import containers keep the options' own dialect,
   * which then hears of no probe.
   */
  readonly dialect?: RuntimeDialect;
}
