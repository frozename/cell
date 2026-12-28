import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { CommandRequest, CommandResult } from "./process.js";
import type { RemovalResult } from "./workspace-discard.js";

import { confinedIO } from "./dependency-cache.js";
import { hostProcessAlive } from "./exec-env-file.js";
import { removeSandboxTmpfsVolumes } from "./tmpfs-volumes.js";
import { UnitCreation } from "./unit-creation.js";
import {
  makeWorkspaceDirectory,
  OWNED_PROBE_ID,
  PROBE_UNIT_PREFIX,
  PROBE_WORKSPACE_PREFIX,
  probeUnitName,
  text,
} from "./validation.js";

export interface ProbeUnitOptions {
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly workspaceRoot: string;
  /** Removes a unit with its volumes, and tells whether both are proven gone. */
  readonly remove: (unit: string) => Promise<RemovalResult>;
  readonly removeProbeWorkspace: (path: string) => Promise<RemovalResult>;
}

/** Units of one backend, in use or not proven removed, after which it creates no more. */
const UNIT_LIMIT = 3;

/** The ids this process, whichever backend of it, uses and has not yet seen gone. */
const claimed = new Set<string>();

type Owner = "this-process" | "other-process" | "none" | "unknown";

function owner(id: string): Owner {
  if (claimed.has(id)) return "this-process";
  const pid = Number(OWNED_PROBE_ID.exec(id)?.[1]);
  if (Number.isNaN(pid)) return "unknown";
  return pid !== process.pid && hostProcessAlive(pid) ? "other-process" : "none";
}

/** Whether a live process may still use the probe unit of this name. */
export function probeUnitInUse(unit: string): boolean {
  if (!unit.startsWith(PROBE_UNIT_PREFIX)) return false;
  const used = owner(unit.slice(PROBE_UNIT_PREFIX.length));
  return used === "this-process" || used === "other-process";
}

/** One probe's unit, volumes and workspace, from its claim until all are proven gone. */
export class ProbeUnit {
  readonly name: string;
  readonly workspace: string;
  private readonly id: string;
  private readonly options: ProbeUnitOptions;
  private readonly creation = new UnitCreation({ followOutput: true });
  /** Whether a container of this name may exist or appear. */
  private container: boolean;
  private removing: Promise<Error | undefined> | undefined;

  private constructor(options: ProbeUnitOptions, id: string, container: boolean) {
    this.options = options;
    this.id = id;
    this.name = probeUnitName(id);
    this.workspace = join(options.workspaceRoot, PROBE_WORKSPACE_PREFIX + id);
    this.container = container;
  }

  /** Claims the id for this process and makes the workspace. A path that exists is not touched. */
  static async open(options: ProbeUnitOptions, probeId: string): Promise<ProbeUnit> {
    const id = `p${String(process.pid)}-${probeId}`;
    if (claimed.has(id)) throw new Error("Podman probe id is already in use");
    claimed.add(id);
    const unit = new ProbeUnit(options, id, false);
    try {
      await makeWorkspaceDirectory(unit.workspace);
    } catch (error) {
      claimed.delete(id);
      throw error;
    }
    return unit;
  }

  /** The unit of an ended process, which may have left any part of it. */
  static leftover(options: ProbeUnitOptions, id: string): ProbeUnit {
    return new ProbeUnit(options, id, true);
  }

  async create(request: CommandRequest): Promise<CommandResult> {
    try {
      return await this.creation.run(this.options.run, request);
    } finally {
      this.container = this.creation.ambiguous;
    }
  }

  /** Removes everything and gives up the claim; resolves to why that is unproven otherwise. */
  remove(): Promise<Error | undefined> {
    return (this.removing ??= this.removeAll()
      .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
      .then((left) => {
        this.removing = undefined;
        if (left === undefined) claimed.delete(this.id);
        return left;
      }));
  }

  private async removeAll(): Promise<Error | undefined> {
    if (this.container) {
      const left = await this.removeContainer();
      if (left !== undefined) return left;
      this.container = false;
    } else await this.removeVolumes();
    const workspace = await this.options.removeProbeWorkspace(this.workspace);
    return workspace.removed ? undefined : workspace.error;
  }

  /** Until the creation is over the container may still appear, so a removal proves nothing. */
  private async removeContainer(): Promise<Error | undefined> {
    const over = !this.creation.started || (await this.creation.over());
    const removed = await this.options.remove(this.name);
    if (!removed.removed) return removed.error;
    return over ? undefined : new Error("Podman probe unit creation may still finish");
  }

  /** Volumes left without a unit hold nothing, and the orphan volume sweep takes them. */
  private async removeVolumes(): Promise<void> {
    const left = await removeSandboxTmpfsVolumes(this.options, this.name).catch(() => "unknown");
    if (left !== undefined) console.error(`probe volumes not proven removed: ${this.name}`);
  }
}

/** The probe units of one backend that are still to be removed, whoever created them. */
export class ProbeUnits {
  private readonly options: ProbeUnitOptions;
  /** Units from their creation until they are proven gone, and how many are being created. */
  private readonly held = new Set<ProbeUnit>();
  private opening = 0;
  /** The held units whose removal failed; each keeps its claim until that is proven. */
  private readonly unproven = new Set<ProbeUnit>();
  private swept = false;
  private sweeping: Promise<void> | undefined;

  constructor(options: ProbeUnitOptions) {
    this.options = options;
  }

  /** Claims a new unit. Refuses while as many as the limit are in use or not proven removed. */
  async open(probeId: string): Promise<ProbeUnit> {
    if (this.opening + this.held.size >= UNIT_LIMIT)
      throw new Error(
        this.unproven.size === 0
          ? "Podman probe units of other probes are still in use"
          : "Podman probe units of earlier probes are not proven removed",
      );
    this.opening += 1;
    try {
      const unit = await ProbeUnit.open(this.options, probeId);
      this.held.add(unit);
      return unit;
    } finally {
      this.opening -= 1;
    }
  }

  /** Removes a unit, and keeps it for the next `reclaim` when that is not proven. */
  async discard(unit: ProbeUnit): Promise<Error | undefined> {
    const left = await unit.remove();
    if (left === undefined) {
      this.held.delete(unit);
      this.unproven.delete(unit);
    } else if (!this.unproven.has(unit)) {
      this.unproven.add(unit);
      console.error(`probe unit not proven removed: ${unit.name}: ${left.message}`);
    }
    return left;
  }

  /** Removes what earlier probes left, those of ended processes included. */
  async reclaim(): Promise<void> {
    if (!this.swept)
      await (this.sweeping ??= this.sweep().finally(() => {
        this.sweeping = undefined;
      }));
    await Promise.all([...this.unproven].map((unit) => this.discard(unit)));
  }

  /**
   * Removes the units and workspaces of processes that have ended, and leaves those of a live one.
   * It is done for good only once it finds neither: a create of an ended process can finish after
   * its unit was looked for, and another process can end later. A failure is logged and does not
   * refuse the backend; the next probe tries again.
   */
  private async sweep(): Promise<void> {
    try {
      const owners = [...(await this.present())].map((id) => ({ id, by: owner(id) }));
      const left = owners.filter(({ by }) => by === "none");
      this.swept = left.length === 0 && owners.every(({ by }) => by !== "other-process");
      for (const { id } of left) {
        const error = await ProbeUnit.leftover(this.options, id).remove();
        if (error !== undefined)
          console.error(`earlier probe unit not proven removed: ${id}: ${error.message}`);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown failure";
      console.error(`probe unit sweep failed: ${reason.slice(0, 4096)}`);
    }
  }

  private async present(): Promise<Set<string>> {
    const { base, run, workspaceRoot } = this.options;
    const listed = await run(
      base(["ps", "--all", "--filter", `name=^${PROBE_UNIT_PREFIX}`, "--format", "{{.Names}}"], {
        outputMaxBytes: 1_048_576,
      }),
    );
    if (
      listed.code !== 0 ||
      listed.timedOut ||
      listed.outputLimitReached ||
      listed.streamsClosedByBound
    )
      throw new Error("Podman container listing failed");
    const entries = await confinedIO<Promise<string[]>, []>(
      dirname(workspaceRoot),
      workspaceRoot,
      readdir,
    );
    const ids = (names: readonly string[], prefix: string): string[] =>
      names.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));
    return new Set([
      ...ids(text(listed.stdout).split(/\r?\n/u), PROBE_UNIT_PREFIX),
      ...ids(entries, PROBE_WORKSPACE_PREFIX),
    ]);
  }
}
