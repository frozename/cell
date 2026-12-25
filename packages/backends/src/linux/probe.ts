import type { Resources } from "@cell/contract";
import type { Stats } from "node:fs";

import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { InvocationProbe } from "./invocation-probe.js";
import type { RuntimeDialect, UnitCreateSpec } from "./runtime-dialect.js";
import type {
  LinuxBackendProbe,
  StorageIsolation,
  StorageLimitStatus,
  WorkspaceSlotEntry,
} from "./types.js";

import { confinedIO } from "./dependency-cache.js";
import { EXEC_WRAPPER } from "./exec-wrapper.js";
import {
  type Inspection,
  probeCapEffReason,
  probeCgroupParentReason,
  probeIdentityReason,
  probeTmpfsInodesReason,
  probeTmpfsMountsReason,
  probeTmpfsSizesReason,
} from "./probe-checks.js";
import { requireProbeCommand } from "./probe-command.js";
import { parseJson, parseProcMap } from "./probe-data.js";
import { type CommandRequest, type CommandResult, podmanFailure } from "./process.js";
import {
  SLOT_QUOTA_REQUIRED_DETAIL,
  slotReferenceOnAnotherFilesystem,
  STORAGE_ISOLATION_REQUIRED_DETAIL,
  storageLimitStatus,
  type StorageProber,
} from "./storage-limit.js";
import { createSandboxTmpfsVolumes, removeSandboxTmpfsVolumes } from "./tmpfs-volumes.js";
import {
  isDigestImage,
  isSafeId,
  makeWorkspaceDirectory,
  type PodmanInfo,
  probeStaticInspectionReason,
  probeUnitName,
  realPath,
  runtimeUnavailableReason,
  text,
} from "./validation.js";

const UNAVAILABLE = "Podman must be rootless with cgroup v2 and the configured storage root";
const MANAGEMENT_OUTPUT_MAX_BYTES = 1_048_576;

/** What the probe detail adds where commands run ungated, or gated without a memory reading. */
function invocationNote({ unavailable, undelegated }: InvocationProbe): string {
  if (unavailable !== undefined)
    return `; invocation isolation unavailable: ${unavailable.slice(0, 2048)}`;
  if (undelegated !== undefined)
    return `; invocation memory peak unavailable: ${undelegated.slice(0, 2048)}`;
  return "";
}

interface ProbeOptions {
  readonly probeInvocation: (unit: string) => Promise<InvocationProbe>;
  readonly images: ReadonlySet<string>;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  /** The probe unit is created as the lease units are, so it proves what they will run. */
  readonly dialect: RuntimeDialect;
  readonly storageRoot: string;
  readonly runRoot: string;
  readonly idSource: () => string;
  readonly workspaceRoot: string;
  readonly dependencyRoot: string;
  readonly dependencyCacheRoot: string;
  readonly storageIsolation: StorageIsolation;
  readonly storageProber: StorageProber;
  readonly workspaceSlots: readonly WorkspaceSlotEntry[] | undefined;
  readonly cgroupParentSlice: string | undefined;
  readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  readonly serviceUid: number;
  readonly serviceGid: number;
  readonly probeInfoTimeoutMs: number;
  readonly removeProbeWorkspace: (
    path: string,
  ) => Promise<{ readonly removed: boolean; readonly error?: Error }>;
  readonly remove: (unit: string) => Promise<{ readonly removed: boolean; readonly error?: Error }>;
  /** Marks the probe unit as this process's own, so the orphan volume sweep skips its volumes. */
  readonly claimUnit: (unit: string) => () => void;
  readonly sweepOrphanVolumes: () => Promise<{ readonly failed: readonly string[] }>;
}
export class LinuxProbe {
  private readonly options: ProbeOptions;
  constructor(options: ProbeOptions) {
    this.options = options;
  }
  /**
   * The dialect hears when every probe started and how it ended: it may hold units back until
   * one has passed, and probes that overlap end in any order.
   */
  async probe(): Promise<LinuxBackendProbe> {
    const ended = this.options.dialect.probing();
    const result = await this.attempt();
    ended(result.available);
    return result;
  }

  private async attempt(): Promise<LinuxBackendProbe> {
    if (this.options.images.size === 0)
      return { available: false, detail: "no images are allowlisted" };
    try {
      const result = await this.options.run(
        this.options.base(["info", "--format", "json"], {
          outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
          timeoutMs: this.options.probeInfoTimeoutMs,
        }),
      );
      if (result.code !== 0)
        return { available: false, detail: podmanFailure("Podman info", result).message };
      if (result.outputLimitReached)
        return { available: false, detail: "Podman info output truncated" };
      const info = parseJson(result.stdout) as PodmanInfo;
      const runtimeProblem = runtimeUnavailableReason(
        info,
        this.options.storageRoot,
        this.options.runRoot,
      );
      if (runtimeProblem !== undefined) return { available: false, detail: runtimeProblem };
      await this.sweepOrphanVolumes();
      const storageLimit = await storageLimitStatus(this.options.storageProber, {
        workspaceRoot: this.options.workspaceRoot,
        cacheRoot: this.options.dependencyCacheRoot,
        graphRoot: this.options.storageRoot,
        slots: this.options.workspaceSlots?.map((slot) => slot.directory),
      });
      const storageRefusal = this.storageRefusal(storageLimit);
      if (storageRefusal !== undefined) return storageRefusal;
      const slotRefusal = await this.slotQuotaRefusal();
      if (slotRefusal !== undefined) return { ...slotRefusal, storageLimit };
      const probeImage = [...this.options.images][0];
      if (!isDigestImage(probeImage)) return { available: false, detail: UNAVAILABLE };
      const probeId = this.options.idSource();
      if (!isSafeId(probeId))
        return { available: false, detail: "Podman probe id source returned an invalid id" };
      const probeResult = await this.probeUnit(probeImage, probeId);
      return probeResult.available ? { ...probeResult, storageLimit } : probeResult;
    } catch (error) {
      const detail = error instanceof Error ? error.message : UNAVAILABLE;
      return { available: false, detail: detail.slice(0, 4096) };
    }
  }

  /**
   * The storage gate: a configured slot pool only keeps its leases bounded under enforced project
   * quota, and required isolation refuses a shared filesystem without active quota.
   */
  private storageRefusal(storageLimit: StorageLimitStatus): LinuxBackendProbe | undefined {
    if (this.options.workspaceSlots !== undefined && storageLimit !== "enforced")
      return { available: false, detail: SLOT_QUOTA_REQUIRED_DETAIL, storageLimit };
    if (this.options.storageIsolation === "required" && storageLimit === "unenforced")
      return { available: false, detail: STORAGE_ISOLATION_REQUIRED_DETAIL, storageLimit };
    return undefined;
  }

  /**
   * Per-slot verification: every configured slot must name a project ID, its directory must exist
   * and carry that same project ID with the inherit flag (read without privilege), and the prober
   * must report positive block and inode limits for that project. statfs reports the soft limit
   * whenever one is set, so the operator requirement is unset soft limits (`bsoft=isoft=0`); the
   * reported numbers are then the hard limits. A zero limit is no limit, so it fails the slot
   * just like a missing one. A missing directory is never accepted, even when an ancestor carries
   * quota.
   */
  private async slotQuotaRefusal(): Promise<LinuxBackendProbe | undefined> {
    const slots = this.options.workspaceSlots;
    if (slots === undefined) return undefined;
    for (const slot of slots) {
      const problem = await this.slotProblem(slot);
      if (problem !== undefined)
        return { available: false, detail: `storage isolation required: ${problem}` };
    }
    return undefined;
  }

  /** The reason one slot fails verification, or undefined when the slot passes every check. */
  private async slotProblem(slot: WorkspaceSlotEntry): Promise<string | undefined> {
    const project = slot.project;
    if (project === undefined) return `workspace slot ${slot.name} has no configured project id`;
    let isDirectory: boolean;
    try {
      isDirectory = (
        await confinedIO<Promise<Stats>, []>(this.options.workspaceRoot, slot.directory, stat)
      ).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) return `workspace slot ${slot.name} directory is missing`;
    const attrs = await this.options.storageProber.slotProjectAttrs(slot.directory, project);
    if (attrs === undefined)
      return `workspace slot ${slot.name} has no readable project attributes`;
    if (attrs.projectId !== project)
      return `workspace slot ${slot.name} is not in project ${String(project)}`;
    if (!attrs.projectInherit) return `workspace slot ${slot.name} lacks the project inherit flag`;
    const quota = await this.options.storageProber.slotQuota(slot.directory, project);
    if (
      quota?.hardBytes === undefined ||
      quota.hardBytes <= 0 ||
      quota.hardInodes === undefined ||
      quota.hardInodes <= 0
    ) {
      // The limits read missing because the slot's parent chain reaches an untagged directory
      // only on another filesystem — a dedicated quota mount tagged at its root, say — so the
      // refusal names the same-filesystem rule that caused the missing limits.
      if (
        await slotReferenceOnAnotherFilesystem(
          (path) => this.options.storageProber.slotProjectAttrs(path, project),
          (path) => this.options.storageProber.device(path),
          slot.directory,
        )
      )
        return `workspace slot ${slot.name} has no verified project quota limits: its parent chain does not reach an untagged directory on the same filesystem`;
      return `workspace slot ${slot.name} has no verified project quota limits`;
    }
    return undefined;
  }

  /**
   * The startup sweep for sandbox tmpfs volumes no container uses. An orphan volume holds no
   * workload and every unit create replaces a stale volume of its own name, so a sweep failure is
   * logged rather than refusing the backend.
   */
  private async sweepOrphanVolumes(): Promise<void> {
    try {
      const { failed } = await this.options.sweepOrphanVolumes();
      if (failed.length > 0)
        console.error(`unproven orphan tmpfs volume removal: ${failed.join(", ").slice(0, 4096)}`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : "orphan tmpfs volume sweep failed");
    }
  }

  private async probeUnit(image: string, probeId: string): Promise<LinuxBackendProbe> {
    const leaseId = `probe-${probeId}`;
    const unit = probeUnitName(probeId);
    const workspace = join(this.options.workspaceRoot, leaseId);
    const limits: Resources = {
      memGiB: 1,
      cpuPct: 100,
      pids: 32,
      timeoutS: 5,
      outputMaxBytes: 4096,
      // Bounds the probe unit's tmpfs mounts so create exercises the size and inode options and
      // the in-unit df checks verify the effective size and inode cap.
      diskGiB: 0.001,
      inodes: 4096,
    };
    const { dialect } = this.options;
    const spec: UnitCreateSpec = {
      container: unit,
      image,
      workspace,
      limits,
      dependencies: this.options.dependencyRoot,
      cgroupParent: this.options.cgroupParentSlice,
    };
    await dialect.prepare("probe");
    await makeWorkspaceDirectory(workspace);
    const releaseClaim = this.options.claimUnit(unit);
    const volumes = await createSandboxTmpfsVolumes(this.options, unit, limits);
    if (volumes !== undefined) {
      await this.removeProbeVolumes(unit);
      releaseClaim();
      await this.options.removeProbeWorkspace(workspace);
      return {
        available: false,
        detail: dialect.failure("probe-create-volumes", volumes).message,
      };
    }
    const created = await this.options.run(this.options.base(dialect.createArgv(spec)));
    if (created.code !== 0) {
      await this.removeProbeVolumes(unit);
      releaseClaim();
      await this.options.removeProbeWorkspace(workspace);
      return {
        available: false,
        detail: dialect.failure("probe-create", created).message,
      };
    }
    let inspectionProblem: string | undefined;
    let invocation: InvocationProbe = {};
    let cleanupFailure: Error | undefined;
    try {
      inspectionProblem = await this.inspectProbeUnit(spec);
      if (inspectionProblem === undefined) invocation = await this.options.probeInvocation(unit);
    } finally {
      const removedUnit = await this.options.remove(unit);
      const removedWorkspace = await this.options.removeProbeWorkspace(workspace);
      cleanupFailure = removedUnit.error ?? removedWorkspace.error;
      if (!removedUnit.removed || !removedWorkspace.removed)
        inspectionProblem ??= cleanupFailure?.message ?? "Podman probe cleanup failed";
    }
    return inspectionProblem === undefined
      ? { available: true, detail: `rootless Podman with cgroup v2${invocationNote(invocation)}` }
      : { available: false, detail: inspectionProblem.slice(0, 4096) };
  }

  /** Removes the probe unit's volumes when the unit was never created, logging an unproven removal. */
  private async removeProbeVolumes(unit: string): Promise<void> {
    const left = await removeSandboxTmpfsVolumes(this.options, unit);
    if (left !== undefined)
      console.error(this.options.dialect.failure("probe-volume-removal", left).message);
  }

  private async inspectProbeUnit(spec: UnitCreateSpec): Promise<string | undefined> {
    const { container: unit, workspace, limits } = spec;
    const { dialect } = this.options;
    const started = await this.options.run(this.options.base(dialect.startArgv(unit)));
    if (started.code !== 0) throw dialect.failure("probe-start", started);
    const inspected = await this.options.run(
      this.options.base(["inspect", unit], { outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES }),
    );
    requireProbeCommand(
      "Podman inspect probe unit",
      inspected,
      "Podman inspect probe unit output truncated",
    );
    const values = parseJson(inspected.stdout) as Inspection[];
    const identity = this.options.identityProvider();
    const staticProblem = probeStaticInspectionReason(
      values,
      limits,
      await realPath(workspace),
      await realPath(this.options.dependencyRoot),
    );
    if (staticProblem !== undefined) return staticProblem;
    const initProblem = await this.probeInitReason(unit);
    if (initProblem !== undefined) return initProblem;
    const stdinProblem = await this.probeExecWrapper(unit);
    if (stdinProblem !== undefined) return stdinProblem;
    const cgroupProblem = await this.probeCgroupParent(unit);
    if (cgroupProblem !== undefined) return cgroupProblem;
    const tmpfsProblem = await this.probeTmpfsSizes(unit, limits);
    if (tmpfsProblem !== undefined) return tmpfsProblem;
    const inodeProblem = await this.probeTmpfsInodes(unit, limits);
    if (inodeProblem !== undefined) return inodeProblem;
    const mountProblem = await this.probeTmpfsMounts(unit);
    if (mountProblem !== undefined) return mountProblem;
    const uidCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/uid_map"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand("Podman probe UID map", uidCheck, "Podman probe UID map output truncated");
    const gidCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/gid_map"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand("Podman probe GID map", gidCheck, "Podman probe GID map output truncated");
    const capsCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/status"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand(
      "Podman probe capabilities",
      capsCheck,
      "Podman probe capabilities output truncated",
    );
    const uidMap = parseProcMap(text(uidCheck.stdout));
    const gidMap = parseProcMap(text(gidCheck.stdout));
    const capEff = /^CapEff:\s*([0-9a-f]+)$/m.exec(text(capsCheck.stdout))?.[1];
    const identityProblem = probeIdentityReason(
      identity,
      this.options.serviceUid,
      this.options.serviceGid,
      uidMap,
      gidMap,
    );
    if (identityProblem !== undefined) return identityProblem;
    const status = text(capsCheck.stdout);
    return (
      probeCapEffReason(capEff) ?? dialect.unitProblem(spec, { inspection: values[0], status })
    );
  }

  private async probeCgroupParent(unit: string): Promise<string | undefined> {
    if (this.options.cgroupParentSlice === undefined) return undefined;
    const cgroupCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/cgroup"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand("Podman probe cgroup", cgroupCheck, "Podman probe cgroup output truncated");
    return probeCgroupParentReason(text(cgroupCheck.stdout), this.options.cgroupParentSlice);
  }

  /**
   * The tmpfs sizes the runner actually applied, read from inside the unit: the inspection's
   * tmpfs options echo what was requested, not what the mount enforces.
   */
  private async probeTmpfsSizes(unit: string, limits: Resources): Promise<string | undefined> {
    const sizes = await this.options.run(
      this.options.base(["exec", unit, "df", "-B1", "/tmp", "/home/sandbox"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand(
      "Podman probe tmpfs sizes",
      sizes,
      "Podman probe tmpfs sizes output truncated",
    );
    return probeTmpfsSizesReason(text(sizes.stdout), limits);
  }

  /**
   * The tmpfs inode caps the runner actually applied, read from inside the unit with df -i:
   * tmpfs reports its nr_inodes cap as the total inode count.
   */
  private async probeTmpfsInodes(unit: string, limits: Resources): Promise<string | undefined> {
    if (limits.inodes === undefined) return undefined;
    const counts = await this.options.run(
      this.options.base(["exec", unit, "df", "-i", "/tmp", "/home/sandbox"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand(
      "Podman probe tmpfs inodes",
      counts,
      "Podman probe tmpfs inodes output truncated",
    );
    return probeTmpfsInodesReason(text(counts.stdout), limits);
  }

  /**
   * The tmpfs mount flags, type, and root ownership the unit actually sees: the tmpfs volumes'
   * options are applied by Podman's volume mount and the bind into the unit, not echoed by
   * inspection.
   */
  private async probeTmpfsMounts(unit: string): Promise<string | undefined> {
    const mountinfo = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/self/mountinfo"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand(
      "Podman probe tmpfs mounts",
      mountinfo,
      "Podman probe tmpfs mounts output truncated",
    );
    const stats = await this.options.run(
      this.options.base(["exec", unit, "stat", "-c", "%n %a %u %g", "/tmp", "/home/sandbox"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    requireProbeCommand(
      "Podman probe tmpfs owners",
      stats,
      "Podman probe tmpfs owners output truncated",
    );
    return probeTmpfsMountsReason(text(mountinfo.stdout), text(stats.stdout));
  }

  private async probeExecWrapper(unit: string): Promise<string | undefined> {
    const stdinProbe = await this.options.run(
      this.options.base(
        [
          "exec",
          "--interactive",
          "--user=1000:1000",
          unit,
          "setsid",
          "/bin/sh",
          "-c",
          EXEC_WRAPPER,
          "cell-exec",
          "cell-probe-stdin",
          "",
          "/bin/sh",
          "-c",
          "command -v cat >/dev/null && command -v sleep >/dev/null && exec /bin/cat",
        ],
        { stdin: new TextEncoder().encode("probe stdin\nsecond line\n") },
      ),
    );
    if (stdinProbe.code !== 0)
      return "Podman probe exec wrapper requires mktemp, mkfifo, cat, and sleep";
    if (text(stdinProbe.stdout) !== "probe stdin\nsecond line\n")
      return "Podman probe exec wrapper did not preserve stdin";
    return undefined;
  }

  private async probeInitReason(unit: string): Promise<string | undefined> {
    const initCheck = await this.options.run(
      this.options.base(["exec", unit, "cat", "/proc/1/comm"], {
        outputMaxBytes: MANAGEMENT_OUTPUT_MAX_BYTES,
      }),
    );
    if (initCheck.code !== 0)
      return `Podman --init is unavailable: ${podmanFailure("Podman init probe", initCheck).message}`;
    if (initCheck.outputLimitReached) throw new Error("Podman init probe output truncated");
    // Podman bind-mounts its init (catatonit) as /run/podman-init, so PID 1 reports either name.
    const initName = text(initCheck.stdout).trim();
    if (initName !== "podman-init" && initName !== "catatonit")
      return `Podman --init probe expected podman-init or catatonit as PID 1, observed ${initName.slice(0, 120) || "empty output"}`;
    return undefined;
  }
}
