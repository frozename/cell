// Startup recovery assumes exclusive ownership of a Podman store. Another backend starting
// against the same store can race a live fetch, including between its create and the listing.
// Unmarked control directories are left alone: their owning store cannot be proven.
import type { RegistryConfig } from "@cell/executor";
import type { Dirent, Stats } from "node:fs";

import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { DependencyCommands } from "./dependency-helper-process.js";
import type { DependencyFetchOutcome, DependencyFetchRequest } from "./dependency-preparer.js";
import type { FetchEngine } from "./podman-dialect.js";
import type { CommandRequest, CommandResult, ExitProvenCommandResult } from "./process.js";

import { BackendConfigError } from "./backend-config-error.js";
import { confinedIO } from "./dependency-cache.js";
import { record } from "./dependency-inputs.js";
import { fetchUnitName, podmanFetchArgv, safeFetchBind } from "./fetch-argv.js";
import {
  FETCH_DRIVER_SCRATCH_UNPROVEN,
  FETCH_DRIVER_START_FAILED,
  FETCH_SCRATCH_FILE,
  fetchBunfig,
  fetchDriverSource,
  fetchScratchExpectations,
} from "./fetch-driver.js";
import { runCommandWithExitProof, waitWithin } from "./process.js";
import { type RegistryProxy, startRegistryProxy } from "./registry-proxy.js";
import {
  createFetchSandboxTmpfsVolumes,
  removeFetchSandboxTmpfsVolumes,
  sandboxTmpfsVolumes,
} from "./tmpfs-volumes.js";
import {
  LEASE_UNIT_PREFIX,
  leaseIdFromFetchUnitName,
  leaseIdFromUnitName,
  text,
} from "./validation.js";

export type OrphanFetchRemovalResult = "removed" | "owned" | "skipped" | "unproven";
export type OrphanFetchRemoval = (name: string) => Promise<OrphanFetchRemovalResult>;

export interface DependencyFetchContainerRemoval {
  /**
   * `unsettled` means a mutating removal child may still be running; `exit` is its observed
   * exit when the runner exposed one. The unit name stays reserved until that exit is proven.
   */
  readonly state: "removed" | "unproven" | "unsettled";
  readonly exit: Promise<number> | undefined;
}

export type FetchCreateCommandResult = CommandResult & {
  /** Marks a result from pre-create volume removal rather than the fetch container create. */
  readonly volumeRemoval?: true;
};

export interface FetchLease {
  /**
   * Registers the fetch unit for release-time removal, waiting for prior name cleanup. The wait can
   * outlive the lease, so `isCurrent` is re-checked after it and a stale caller registers nothing.
   */
  beginFetch(leaseId: string, isCurrent?: () => boolean): Promise<string>;
  fetchOpen(leaseId: string): boolean;
  /** Waits for prior name cleanup, then removes; a caller that is no longer current removes nothing. */
  removeFetchUnit(leaseId: string, isCurrent?: () => boolean): Promise<void>;
  removeOrphanFetchUnit(name: string): Promise<OrphanFetchRemovalResult>;
  createFetchUnit(
    leaseId: string,
    create: (
      trackExit: NonNullable<CommandRequest["trackExit"]>,
      trackRemovalExit: (exit: Promise<number> | undefined) => void,
    ) => Promise<FetchCreateCommandResult>,
  ): Promise<CommandResult>;
  /** Takes ownership of the fill's bind sources if removal cannot be proven. */
  endFetch(leaseId: string, reclaimIfUnproven?: () => Promise<void>): Promise<void>;
  /** Retires the lease whose fetch unit could not prove its scratch mounts. */
  retireDependencyLease(leaseId: string): void;
}

interface FetchOptions {
  readonly commands: DependencyCommands;
  readonly registry: RegistryConfig;
  readonly origins: readonly string[];
  readonly cgroupParent: string | undefined;
  /** The engine options the backend creates its units with; none leaves the host's defaults. */
  readonly engine?: FetchEngine | undefined;
  readonly controlRoot: string;
  readonly storeIdentity: string;
  readonly serviceUid: number;
  readonly timeoutMs: number;
  readonly sweepStaging: () => Promise<void>;
  readonly removeStage: (staging: string) => Promise<void>;
}

const unavailable = {
  ok: false,
  reason: "unavailable",
  detail: "Dependency fetch unit unavailable",
} as const;
const closed = {
  ok: false,
  reason: "aborted",
  detail: "Dependency fetch stopped because the lease closed",
} as const;
const aborted = { ok: false, reason: "aborted", detail: "Dependency fill was aborted" } as const;

export function fetchSettings(options: {
  readonly serviceUid: number;
  readonly dependencyFetchControlRoot?: string;
  readonly dependencyFetchTimeoutMs?: number;
}): Pick<FetchOptions, "controlRoot" | "timeoutMs"> {
  const controlRoot =
    options.dependencyFetchControlRoot ?? "/run/user/" + String(options.serviceUid) + "/cell-fetch";
  const timeoutMs = options.dependencyFetchTimeoutMs ?? 600_000;
  if (!safeFetchBind(controlRoot) || Buffer.byteLength(controlRoot) > 64)
    throw new BackendConfigError("INVALID_OPTION", "dependency fetch control root is invalid");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new BackendConfigError(
      "INVALID_OPTION",
      "dependency fetch deadline must be a positive integer",
    );
  return { controlRoot, timeoutMs };
}

async function fetchContainerAbsent(commands: DependencyCommands, name: string): Promise<boolean> {
  const result = await commands.run(
    commands.base(["container", "exists", name], { timeoutMs: 10_000, outputMaxBytes: 4096 }),
  );
  // Podman uses 1 for absence, printing nothing, and 125 when it could not check storage.
  return (
    result.code === 1 &&
    !result.timedOut &&
    !result.outputLimitReached &&
    !result.streamsClosedByBound &&
    result.stdout.length === 0 &&
    result.stderr.length === 0
  );
}

export async function removeDependencyFetchContainer(
  commands: DependencyCommands,
  name: string,
): Promise<DependencyFetchContainerRemoval> {
  if (leaseIdFromFetchUnitName(name) === undefined) return { state: "unproven", exit: undefined };
  let removal: ExitProvenCommandResult;
  try {
    removal = await runCommandWithExitProof(
      commands.run,
      commands.base(["rm", "--force", "--volumes", "--time", "0", name], {
        timeoutMs: 10_000,
        outputMaxBytes: 4096,
      }),
    );
  } catch {
    return { state: "unsettled", exit: undefined };
  }
  if (!removal.exitProven) return { state: "unsettled", exit: removal.exit };
  let absent: boolean;
  try {
    absent = await fetchContainerAbsent(commands, name);
  } catch {
    return { state: "unproven", exit: undefined };
  }
  if (!absent) return { state: "unproven", exit: undefined };
  let volumes: ExitProvenCommandResult | undefined;
  try {
    volumes = await removeFetchSandboxTmpfsVolumes(commands, name);
  } catch {
    return { state: "unsettled", exit: undefined };
  }
  if (volumes === undefined) return { state: "removed", exit: undefined };
  return volumes.exitProven
    ? { state: "unproven", exit: undefined }
    : { state: "unsettled", exit: volumes.exit };
}

export class FetchRemovalUnproven extends Error {
  constructor(cause: unknown) {
    super("slot must be retired: fetch unit removal could not be proven", { cause });
  }
}

async function requireFetchRemoval(
  lease: FetchLease,
  leaseId: string,
  reclaim: () => Promise<void>,
): Promise<void> {
  try {
    await lease.endFetch(leaseId, reclaim);
  } catch (error) {
    throw new FetchRemovalUnproven(error);
  }
}

function isRetirement(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("slot must be retired:");
}

function termination(
  request: DependencyFetchRequest,
  lease: FetchLease,
): typeof aborted | typeof closed | undefined {
  if (request.signal.aborted) return aborted;
  if (!lease.fetchOpen(request.leaseId)) return closed;
  return undefined;
}

function failure(detail: string, stderr?: Uint8Array): DependencyFetchOutcome {
  // Drop one terminal line ending and map each byte to ASCII so truncation
  // cannot split a character or introduce another line in the operator detail.
  const tail =
    stderr === undefined
      ? ""
      : Buffer.from(stderr.subarray(-4098))
          .toString("latin1")
          .replace(/\r?\n$/u, "")
          .replaceAll(/[^ -~]/gu, "?")
          .slice(-4096);
  return { ok: false, reason: "build_failed", detail: tail === "" ? detail : detail + "\n" + tail };
}

function commandFailed(result: CommandResult): boolean {
  return (
    result.code !== 0 || result.timedOut || result.outputLimitReached || result.streamsClosedByBound
  );
}

function skippedBeforeDispatch(name: string): Error {
  return new Error(`Orphan dependency fetch removal skipped before dispatch: ${name}`);
}

function removalUnproven(name: string): Error {
  return new Error(`Orphan dependency fetch removal could not be proven: ${name}`);
}

type SweepFailure = { readonly error: Error; readonly beforeDispatch: boolean };

async function attemptOrphanRemoval(
  removeOrphan: OrphanFetchRemoval,
  name: string,
  failures: SweepFailure[],
): Promise<void> {
  let outcome: OrphanFetchRemovalResult;
  try {
    outcome = await removeOrphan(name);
  } catch {
    outcome = "unproven";
  }
  if (outcome === "removed" || outcome === "owned") return;
  const beforeDispatch = outcome === "skipped";
  failures.push({
    error: beforeDispatch ? skippedBeforeDispatch(name) : removalUnproven(name),
    beforeDispatch,
  });
}

async function unitNames(commands: DependencyCommands): Promise<Set<string>> {
  const listed = await commands.run(
    commands.base(["ps", "--all", "--format", "{{.Names}}"], {
      outputMaxBytes: 1024 * 1024,
    }),
  );
  if (commandFailed(listed)) throw new Error("Dependency fetch sweep unavailable");
  return new Set(text(listed.stdout).split(/\r?\n/u));
}

/** Which kinds of unit are listed, in any state. Rejects when the listing fails. */
export async function unitsListed(
  commands: DependencyCommands,
): Promise<{ readonly fetch: boolean; readonly lease: boolean }> {
  const names = [...(await unitNames(commands))];
  return {
    fetch: names.some((name) => leaseIdFromFetchUnitName(name) !== undefined),
    lease: names.some((name) => leaseIdFromUnitName(name) !== undefined),
  };
}

async function sweepFetchContainers(
  commands: DependencyCommands,
  removeOrphan: OrphanFetchRemoval,
  skipLiveLeaseUnits = false,
): Promise<void> {
  const units = await unitNames(commands);
  const failures: SweepFailure[] = [];
  for (const name of units) {
    const leaseId = leaseIdFromFetchUnitName(name);
    if (leaseId === undefined) continue;
    if (skipLiveLeaseUnits && units.has(LEASE_UNIT_PREFIX + leaseId)) {
      failures.push({ error: skippedBeforeDispatch(name), beforeDispatch: true });
      continue;
    }
    await attemptOrphanRemoval(removeOrphan, name, failures);
  }
  if (failures.length > 0) {
    const aggregate = new AggregateError(
      failures.map(({ error }) => error),
      "Orphan dependency fetch removal could not be proven",
    );
    if (failures.every(({ beforeDispatch }) => beforeDispatch))
      Object.assign(aggregate, { inventoryEvidenceUsable: true });
    throw aggregate;
  }
}

/** Removes orphaned fetch units whose lease units are absent; the callback owns registration safety. */
export function sweepDependencyFetchContainers(
  commands: DependencyCommands,
  removeOrphan: OrphanFetchRemoval,
): Promise<void> {
  return sweepFetchContainers(commands, removeOrphan, true);
}

/** Whether the stopped fetch unit's driver exited because its scratch mounts were not proven. */
function scratchUnproven(result: CommandResult): boolean {
  if (commandFailed(result)) return false;
  try {
    const state: unknown = JSON.parse(text(result.stdout));
    return (
      record(state) &&
      (state["Status"] === "exited" || state["Status"] === "stopped") &&
      state["ExitCode"] === FETCH_DRIVER_SCRATCH_UNPROVEN
    );
  } catch {
    return false;
  }
}

function classify(
  result: CommandResult,
  proxy: RegistryProxy,
  stderr: Uint8Array,
): DependencyFetchOutcome {
  if (commandFailed(result)) return unavailable;
  const state: unknown = JSON.parse(text(result.stdout));
  if (!record(state)) return unavailable;
  const { Status, ExitCode, OOMKilled, Error: stateError, StartedAt } = state;
  if (
    (Status !== "exited" && Status !== "stopped") ||
    typeof ExitCode !== "number" ||
    !Number.isSafeInteger(ExitCode) ||
    ExitCode < 0 ||
    typeof OOMKilled !== "boolean" ||
    stateError !== "" ||
    typeof StartedAt !== "string" ||
    !Number.isFinite(Date.parse(StartedAt)) ||
    StartedAt.startsWith("0001-01-01") ||
    ExitCode === FETCH_DRIVER_START_FAILED
  )
    return unavailable;
  const { denied, upstreamFailures, internalErrors } = proxy.stats();
  if (ExitCode !== 0 && internalErrors > 0) return unavailable;
  if (OOMKilled) return failure("Dependency fetch ran out of memory", stderr);
  if (ExitCode === 0) return { ok: true };
  return failure(
    `Dependency fetch exited with code ${String(ExitCode)} (proxy denied ${String(denied)}, upstream failures ${String(upstreamFailures)}, internal errors ${String(internalErrors)})`,
    stderr,
  );
}

async function cleanup(
  steps: readonly (() => Promise<void>)[],
  retirement: Error | undefined,
): Promise<void> {
  const errors: unknown[] = retirement === undefined ? [] : [retirement];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}

function scopedFetchLease(lifecycle: FetchLease, isCurrent: () => boolean): FetchLease {
  return {
    beginFetch: (id) => lifecycle.beginFetch(id, isCurrent),
    fetchOpen: (id) => isCurrent() && lifecycle.fetchOpen(id),
    removeFetchUnit: (id) => lifecycle.removeFetchUnit(id, isCurrent),
    removeOrphanFetchUnit: (name) => lifecycle.removeOrphanFetchUnit(name),
    createFetchUnit: (id, create): Promise<CommandResult> => {
      // The registration is the lease id's, not the caller's: never create into a successor's.
      if (!isCurrent()) throw new Error("dependency fetch is not open for create");
      return lifecycle.createFetchUnit(id, create);
    },
    endFetch: (id, reclaim) => (isCurrent() ? lifecycle.endFetch(id, reclaim) : Promise.resolve()),
    retireDependencyLease: (id): void => {
      if (isCurrent()) lifecycle.retireDependencyLease(id);
    },
  };
}

const PROXY_STOP_WAIT_MS = 1_000;

export class FetchUnit {
  private readiness?: Promise<void>;
  private readonly pendingControls = new Set<() => Promise<void>>();
  private readonly options: FetchOptions;
  private readonly bunfig: string;
  private readonly storeMarker: string;

  constructor(options: FetchOptions) {
    this.options = options;
    this.bunfig = fetchBunfig(options.registry);
    // A marker scopes recovery without spending more of the Unix socket path budget.
    this.storeMarker = `store-${createHash("sha256").update(options.storeIdentity).digest("hex")}`;
  }

  ready(lease: FetchLease): Promise<void> {
    for (const remove of this.pendingControls) void remove().catch(() => undefined);
    this.readiness ??= this.sweep(lease).catch((error: unknown) => {
      delete this.readiness;
      throw error;
    });
    return this.readiness;
  }

  async fetch(
    request: DependencyFetchRequest,
    lifecycle: FetchLease,
    isCurrent: () => boolean = () => true,
  ): Promise<DependencyFetchOutcome> {
    const lease = scopedFetchLease(lifecycle, isCurrent);
    const notOpen = termination(request, lease);
    if (notOpen !== undefined) return notOpen;
    const { leaseId } = request;
    const { controlRoot, origins } = this.options;
    let control: string | undefined;
    let proxy: RegistryProxy | undefined;
    let name: string;
    try {
      name = await lease.beginFetch(leaseId);
    } catch (error) {
      // The wait for an earlier removal can outlive the lease or the caller's generation.
      const ended = termination(request, lease);
      if (ended !== undefined) return ended;
      throw error;
    }
    let retirement: Error | undefined;
    let outcome: DependencyFetchOutcome = unavailable;
    try {
      const path = join(controlRoot, randomBytes(8).toString("hex"));
      const socketPath = join(path, "proxy.sock");
      if (Buffer.byteLength(socketPath) > 100) return unavailable;
      await this.ensureControlRoot();
      await confinedIO(controlRoot, path, mkdir, { mode: 0o755, recursive: false });
      control = path;
      await confinedIO(controlRoot, join(control, this.storeMarker), mkdir, { mode: 0o700 });
      await this.writeControlFiles(control, request);
      proxy = await startRegistryProxy({ socketPath, origins });
      await confinedIO(controlRoot, socketPath, chmod, 0o666);
      const beforeRemoval = termination(request, lease);
      if (beforeRemoval !== undefined) return beforeRemoval;
      await lease.removeFetchUnit(leaseId);
      outcome = await this.runUnit(request, lease, name, control, proxy, isCurrent);
    } catch (error) {
      if (isRetirement(error)) retirement = error;
      else outcome = termination(request, lease) ?? unavailable;
    } finally {
      await this.finishFetch(lease, request, control, proxy, retirement);
    }
    return termination(request, lease) ?? outcome;
  }

  private async finishFetch(
    lease: FetchLease,
    { leaseId, staging }: DependencyFetchRequest,
    control: string | undefined,
    proxy: RegistryProxy | undefined,
    retirement: Error | undefined,
  ): Promise<void> {
    // Start closing immediately, but never gate the Podman removal attempt on the listener.
    let stopping = proxy?.stop();
    void stopping?.catch(() => undefined);
    let reclaiming: Promise<void> | undefined;
    const finishControl = async (): Promise<void> => {
      if (control === undefined) return;
      const closing = stopping ?? proxy?.stop();
      stopping = undefined;
      if (closing !== undefined && !(await waitWithin(closing, PROXY_STOP_WAIT_MS)))
        throw new Error("Dependency fetch proxy stop could not be proven");
      await this.removeControl(control);
    };
    const reclaimControl = (): Promise<void> => {
      reclaiming ??= finishControl().then(
        () => {
          this.pendingControls.delete(reclaimControl);
          reclaiming = undefined;
        },
        (error: unknown) => {
          reclaiming = undefined;
          throw error;
        },
      );
      return reclaiming;
    };
    const removeControl = (): Promise<void> => {
      if (control === undefined) return Promise.resolve();
      this.pendingControls.add(reclaimControl);
      return reclaimControl();
    };
    // Only a failed container removal transfers ownership of staging to the registration.
    await requireFetchRemoval(lease, leaseId, () =>
      cleanup([(): Promise<void> => this.options.removeStage(staging), removeControl], undefined),
    );
    await cleanup([removeControl], retirement);
  }

  private async runUnit(
    request: DependencyFetchRequest,
    lease: FetchLease,
    name: string,
    control: string,
    proxy: RegistryProxy,
    isCurrent: () => boolean,
  ): Promise<DependencyFetchOutcome> {
    const { cgroupParent, engine, timeoutMs } = this.options;
    const { signal } = request;
    // Before any volume exists: a fetch unit the engine options do not allow yet creates nothing.
    // The fill then reports only "unavailable", so the reason is logged here.
    try {
      await engine?.prepare();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "its engine options are not ready";
      console.error(`dependency fetch unit not created: ${reason}`);
      return unavailable;
    }
    const beforeCreate = termination(request, lease);
    if (beforeCreate !== undefined) return beforeCreate;
    const created = await lease.createFetchUnit(
      request.leaseId,
      async (trackExit, trackRemovalExit) => {
        const volumes = await createFetchSandboxTmpfsVolumes(
          this.options.commands,
          name,
          request.limits,
          { signal },
          trackRemovalExit,
        );
        if (volumes !== undefined) {
          if (volumes.source !== "removal") return volumes.result;
          return { ...volumes.result, volumeRemoval: true };
        }
        // A close or a re-created lease during the volume create must stop before the container.
        if (termination(request, lease) !== undefined)
          throw new Error("dependency fetch is closed");
        const argv = podmanFetchArgv({
          ...request,
          control,
          cgroupParent,
          engine: engine?.options,
        });
        return await this.run(argv, {
          outputMaxBytes: 4096,
          signal,
          trackExit,
        });
      },
    );
    const afterCreate = termination(request, lease);
    if (afterCreate !== undefined) return afterCreate;
    if (created.code !== 0 || created.timedOut) return unavailable;
    let started: CommandResult;
    let state: CommandResult | undefined;
    try {
      started = await this.run(["start", "--attach", name], {
        timeoutMs,
        outputMaxBytes: 65_536,
        signal,
      });
    } finally {
      state = await this.inspectStartedUnit(lease, request.leaseId, name, isCurrent);
    }
    const afterStart = termination(request, lease);
    if (afterStart !== undefined) return afterStart;
    if (started.timedOut) return failure("Dependency fetch timed out");
    return state === undefined ? unavailable : classify(state, proxy, started.stderr);
  }

  private async inspectStartedUnit(
    lease: FetchLease,
    leaseId: string,
    name: string,
    isCurrent: () => boolean,
  ): Promise<CommandResult | undefined> {
    if (!isCurrent()) return undefined;
    // Inspect without the fill's abort signal: the driver may have exited as attachment ended.
    const state = await this.run(
      ["inspect", "--type", "container", "--format", "{{json .State}}", name],
      { outputMaxBytes: 65_536 },
    ).catch(() => undefined);
    if (!isCurrent()) return undefined;
    if (state !== undefined && scratchUnproven(state)) {
      lease.retireDependencyLease(leaseId);
      throw new Error("slot must be retired: dependency fetch scratch mounts could not be proven");
    }
    return state;
  }

  private run(argv: readonly string[], extras: Partial<CommandRequest>): Promise<CommandResult> {
    const { commands } = this.options;
    return commands.run(commands.base(argv, extras));
  }

  private async ensureControlRoot(): Promise<void> {
    const { controlRoot, serviceUid } = this.options;
    const parent = dirname(controlRoot);
    try {
      await confinedIO(parent, controlRoot, mkdir, { mode: 0o700, recursive: false });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    const info = await confinedIO<Promise<Stats>, [{ bigint: false }]>(parent, controlRoot, lstat, {
      bigint: false,
    });
    if (!info.isDirectory() || info.uid !== serviceUid || (info.mode & 0o077) !== 0)
      throw new Error("Dependency fetch control root is not private");
  }

  private async writeControlFiles(control: string, request: DependencyFetchRequest): Promise<void> {
    const { controlRoot } = this.options;
    // Bun's resolver must be able to list the read-only bind as an unmapped user.
    await confinedIO(controlRoot, control, chmod, 0o755);
    for (const [name, source] of [
      ["driver.js", fetchDriverSource()],
      ["bunfig.toml", this.bunfig],
      [
        FETCH_SCRATCH_FILE,
        fetchScratchExpectations(
          sandboxTmpfsVolumes(fetchUnitName(request.leaseId), request.limits),
        ),
      ],
    ] as const) {
      const path = join(control, name);
      await confinedIO(controlRoot, path, writeFile, source, { mode: 0o444, flag: "wx" });
      await confinedIO(controlRoot, path, chmod, 0o444);
    }
  }

  private removeControl(path: string): Promise<void> {
    return confinedIO(this.options.controlRoot, path, rm, { recursive: true, force: true });
  }

  private async sweep(lease: FetchLease): Promise<void> {
    await sweepFetchContainers(this.options.commands, (name: string) =>
      lease.removeOrphanFetchUnit(name),
    );
    await this.options.sweepStaging();
    await this.sweepControl();
  }

  private async sweepControl(): Promise<void> {
    const { controlRoot } = this.options;
    await this.ensureControlRoot();
    const children = await confinedIO<Promise<Dirent[]>, [{ withFileTypes: true }]>(
      dirname(controlRoot),
      controlRoot,
      readdir,
      { withFileTypes: true },
    );
    for (const child of children) {
      if (!child.isDirectory() || !/^[0-9a-f]{16}$/u.test(child.name)) continue;
      const path = join(controlRoot, child.name);
      if (await this.ownsControl(path)) await this.removeControl(path);
    }
  }

  private async ownsControl(path: string): Promise<boolean> {
    const marker = join(path, this.storeMarker);
    const info = await confinedIO<Promise<Stats>, [{ bigint: false }]>(path, marker, lstat, {
      bigint: false,
    }).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    return info?.isDirectory() === true && info.uid === this.options.serviceUid;
  }
}
