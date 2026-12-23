import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { getuid } from "node:process";

import {
  type CommandRequest,
  type CommandResult,
  ContainerLifecycle,
  type FetchLease,
  FetchUnit,
  LeaseTeardown,
  removeDependencyFetchContainer,
} from "#linux-backend";
import { WorkspaceBatchGate } from "#linux-workspace-applier";

import { encoder, inputs, registry, signal, tuple } from "./dependency-fixtures.js";
import { eagerOnlyMarks } from "./eager-only-marks.js";
import { image, limits } from "./harness.js";

export const leaseId = "fixture";
export const name = "cell.fetch-fixture";
const storeIdentity = "/state/podman/root";
export const storeMarker = `store-${createHash("sha256").update(storeIdentity).digest("hex")}`;
export const request = { leaseId, image, limits, tuple, inputs, signal, staging: "/state/stage" };
const state = {
  Status: "exited",
  ExitCode: 0,
  OOMKilled: false,
  Error: "",
  StartedAt: "2026-01-01T00:00:00Z",
};

interface Script {
  readonly names?: string;
  readonly state?: Partial<typeof state>;
  readonly createCode?: number;
  readonly inspectCode?: number;
  readonly onInspect?: () => Promise<void>;
  readonly releaseControls?: Pick<
    ConstructorParameters<typeof ContainerLifecycle>[0],
    "invocations" | "invocationBoundary" | "cancelWorkspaceBatch"
  >;
  readonly onRemove?: () => Partial<CommandResult> | Promise<Partial<CommandResult>>;
  readonly onVolume?: (
    argv: readonly string[],
  ) => Partial<CommandResult> | Promise<Partial<CommandResult>>;
  readonly onStart?: (request: CommandRequest) => Promise<Partial<CommandResult>>;
  readonly onCreate?: (control: string) => Promise<void>;
  readonly onExists?: () => Partial<CommandResult> | Promise<Partial<CommandResult>>;
  readonly runCreate?: (command: CommandRequest) => Promise<CommandResult>;
  readonly runRemove?: (command: CommandRequest) => Promise<CommandResult>;
  readonly runVolume?: (command: CommandRequest) => Promise<CommandResult>;
  readonly removeStage?: (staging: string) => Promise<void>;
  readonly removalWaitMs?: number;
}

function result(patch: Partial<CommandResult> = {}): CommandResult {
  return {
    code: 0,
    stdout: encoder.encode(""),
    stderr: encoder.encode(""),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...patch,
  };
}

interface FakeFetch {
  readonly calls: CommandRequest[];
  readonly commands: Parameters<typeof removeDependencyFetchContainer>[0];
  readonly controlRoot: string;
  readonly lease: FetchLease;
  readonly realLease: ContainerLifecycle;
  readonly lifecycle: string[];
  readonly retired: string[];
  readonly scenarios: {
    open: boolean;
    psFails: boolean;
    psTruncated: boolean;
    psDrainBounded: boolean;
    stagingSweeps: number;
  };
  readonly unit: FetchUnit;
  /** The `podman volume` commands, kept apart from the unit lifecycle verbs. */
  readonly volumes: (readonly string[])[];
  clean(): Promise<void>;
}

interface FetchLeaseParts {
  readonly scenarios: { open: boolean };
  readonly lifecycle: string[];
  readonly retired: string[];
  readonly removeFetchUnit: () => Promise<void>;
  readonly commands: Parameters<typeof removeDependencyFetchContainer>[0];
}

function fetchLease(parts: FetchLeaseParts): FetchLease {
  const { scenarios, lifecycle, retired, removeFetchUnit, commands } = parts;
  return {
    beginFetch(id): Promise<string> {
      if (id !== leaseId) throw new Error("unexpected lease");
      lifecycle.push("begin");
      return Promise.resolve(name);
    },
    fetchOpen: (): boolean => scenarios.open,
    removeFetchUnit,
    removeOrphanFetchUnit: async (unit) =>
      (await removeDependencyFetchContainer(commands, unit)).state === "removed"
        ? "removed"
        : "unproven",
    createFetchUnit: (_id, create): Promise<CommandResult> =>
      create(
        () => undefined,
        () => undefined,
      ),
    async endFetch(): Promise<void> {
      lifecycle.push("end");
      await removeFetchUnit();
    },
    retireDependencyLease(id): void {
      retired.push(id);
    },
  };
}

export async function fake(script: Script = {}): Promise<FakeFetch> {
  const controlRoot = await mkdtemp("/tmp/cfu-");
  const uid = getuid?.();
  if (uid === undefined) throw new Error("missing uid");
  const scenarios = {
    open: true,
    psFails: false,
    psTruncated: false,
    psDrainBounded: false,
    stagingSweeps: 0,
  };
  const calls: CommandRequest[] = [];
  const lifecycle: string[] = [];
  const volumes: (readonly string[])[] = [];
  const retired: string[] = [];
  const create = async (command: CommandRequest): Promise<CommandResult> => {
    if (script.runCreate !== undefined) return await script.runCreate(command);
    const [control] = await readdir(controlRoot);
    if (control === undefined) throw new Error("control directory missing");
    await script.onCreate?.(join(controlRoot, control));
    return result({ code: script.createCode ?? 0 });
  };
  const run = async (command: CommandRequest): Promise<CommandResult> => {
    if (command.argv[0] === "volume") {
      volumes.push(command.argv);
      if (script.runVolume !== undefined) return await script.runVolume(command);
      return result(await script.onVolume?.(command.argv));
    }
    const verb = command.argv[0];
    calls.push(command);
    if (verb !== undefined) lifecycle.push(verb);
    switch (verb ?? "") {
      case "ps":
        return result({
          code: scenarios.psFails ? 125 : 0,
          outputLimitReached: scenarios.psTruncated,
          streamsClosedByBound: scenarios.psDrainBounded,
          stdout: encoder.encode(script.names ?? ""),
        });
      case "rm":
        if (script.runRemove !== undefined) return await script.runRemove(command);
        return result(await script.onRemove?.());
      case "container":
        return result({ code: 1, ...(await script.onExists?.()) });
      case "create":
        return await create(command);
      case "start":
        return result(await script.onStart?.(command));
      case "inspect":
        await script.onInspect?.();
        return result({
          code: script.inspectCode ?? 0,
          stdout: encoder.encode(JSON.stringify({ ...state, ...script.state })),
        });
      default:
        throw new Error("unexpected command");
    }
  };
  const removeFetchUnit = async (): Promise<void> => {
    await run({ argv: ["rm", "--force", "--volumes", "--time", "0", name], env: {} });
  };
  const commands = {
    base: (argv: readonly string[], extras?: Partial<CommandRequest>): CommandRequest => ({
      argv,
      env: {},
      ...extras,
    }),
    run,
  };
  const lease = fetchLease({ scenarios, lifecycle, retired, removeFetchUnit, commands });
  const realLease = new ContainerLifecycle({
    ...commands,
    dependencyRoot: "/state/dependencies",
    uncreatedLeases: eagerOnlyMarks,
    cgroupParentSlice: undefined,
    kinds: new Map([[leaseId, "check"]]),
    invocations: new Map(),
    suspended: new Set([leaseId]),
    managedViews: new Map(),
    retiredLeases: new Set(),
    teardown: new LeaseTeardown(),
    workspaceGate: new WorkspaceBatchGate(),
    cancelWorkspaceBatch: (): Promise<void> => Promise.resolve(),
    ...script.releaseControls,
    ...(script.removalWaitMs === undefined ? {} : { fetchRemovalWaitMs: script.removalWaitMs }),
  });
  const unit = new FetchUnit({
    commands,
    registry,
    origins: ["https://registry.example"],
    controlRoot,
    storeIdentity,
    cgroupParent: "fixture.slice",
    serviceUid: uid,
    timeoutMs: 12345,
    removeStage:
      script.removeStage ??
      ((): Promise<void> => Promise.reject(new Error("unexpected staging removal"))),
    sweepStaging: (): Promise<void> => {
      scenarios.stagingSweeps += 1;
      return Promise.resolve();
    },
  });
  return {
    calls,
    commands,
    controlRoot,
    lease,
    realLease,
    lifecycle,
    retired,
    scenarios,
    unit,
    volumes,
    clean: (): Promise<void> => rm(controlRoot, { recursive: true, force: true }),
  };
}
