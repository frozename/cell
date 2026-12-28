import type {
  AcquireRequest,
  AcquireResponse,
  DataPlaneVerb,
  Resources,
  SandboxKind,
} from "@cell/contract";
import type {
  ArchiveEntry,
  BackendProbe,
  DependencyPreparer,
  InspectedEntry,
  IsolationBackend,
  IsolationChild,
  IsolationExit,
  IsolationLeaseOptions,
  IsolationSpawnOptions,
  IsolationUnit,
  PrepareNetwork,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
  WorkspaceTreeUsage,
} from "@cell/executor";

import { decodeDataPlaneError, SyncPlanResponseSchema } from "@cell/contract";
import { expect } from "bun:test";

import { createNodeService, type NodeService, type NodeServiceDependencies } from "../src/index.js";
import { catalogue, selectedClass } from "./admission-fixtures.js";
import { acquireInput, data, fixture } from "./control-fixtures.js";
import { encode, execArgs } from "./data-plane-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";

const verbs: readonly DataPlaneVerb[] = [
  "hello",
  "version",
  "probe",
  "sync-plan",
  "sync-apply",
  "exec",
  "run",
  "prepare",
  "gc",
];
const stash = { bytes: 4096, inodes: 2 };

function offered(state: { offerSignal?: boolean; verbs?: DataPlaneVerb[] }): DataPlaneVerb[] {
  if (state.verbs !== undefined) return [...state.verbs];
  return state.offerSignal === true ? [...verbs, "signal"] : [...verbs];
}

type Latch = ReturnType<typeof Promise.withResolvers<undefined>>;
type Revalidate = (request: WorkspaceRevalidationRequest) => Promise<WorkspaceRevalidation>;
type BackendState = {
  workspaces: Set<string>;
  quarantined: Set<string>;
  roots: string[];
  stops: string[];
  cleanups: string[];
  removals: string[];
  quarantineRemovals: string[];
  sweeps: string[];
  adoptions: [string, string][];
  leaseOptions: IsolationLeaseOptions[];
  /** The slot each adoption was asked to place the reused tree in, in call order. */
  adoptSlots: (string | undefined)[];
  /** The class limits each adoption was asked to budget-check, in call order. */
  adoptLimits: (Resources | undefined)[];
  installed: ArchiveEntry[];
  /** What the unit's workspace inspection reports; empty by default. */
  inspected?: readonly InspectedEntry[];
  /** Awaited by each inspection of a unit's workspace, before it reports. */
  onInspect?: () => Promise<void>;
  /** How often a unit was asked for the complete inspection that only the check cache needs. */
  completeInspections: number;
  /** The exit code of every spawned child; 7 by default. */
  exitRc?: number;
  /** Every path list the unit's applier was asked to remove. */
  entryRemovals: string[][];
  onMeasure?: (id: string) => Promise<undefined>;
  revalidate?: Revalidate;
  adoptError?: Error;
  /** Awaited inside the adopt helper, before its rename. */
  beforeAdopt?: () => Promise<void>;
  quarantineError?: Error;
  /** The rename lands before the helper reports the configured error. */
  renameLands?: boolean;
  /**
   * The helper reports the configured error while it is still running: its
   * rename is queued here and lands, never replacing a target, when run.
   */
  lateRename?: boolean;
  lateMoves: (() => void)[];
  beforeMkdir?: (id: string) => void;
  dependencies?: DependencyPreparer;
  classPrepareNetwork?: PrepareNetwork;
  dataPlanePrepareNetwork?: PrepareNetwork;
  received: number[][];
  spawnHold?: Latch;
  spawned: Latch;
  failMkdir: boolean;
  failCreate: boolean;
  /** Whether a failed create hands over its unit's removal, which then counts as a cleanup. */
  removableCreate: boolean;
  failCleanup: boolean;
  failStop: boolean;
  marker(leaseId: string): Promise<boolean>;
  /** Grants and configures the signal verb alongside the default verbs. */
  offerSignal?: boolean;
  /** The unit's exact signal delivery; absent means the unit cannot signal. */
  signal?: NonNullable<IsolationUnit["signal"]>;
  /** The unit's hardened git-in importer; absent means the unit cannot import. */
  gitImport?: NonNullable<IsolationUnit["gitImport"]>;
  /** The kind of the catalogue's one class; check by default. */
  classKind?: SandboxKind;
  /** Replaces the granted and configured verbs, signal included. */
  verbs?: DataPlaneVerb[];
};

function adoptTree(
  state: BackendState,
  donorId: string,
  newLeaseId: string,
  slot?: string,
  limits?: Resources,
): Promise<string> {
  state.adoptions.push([donorId, newLeaseId]);
  state.adoptSlots.push(slot);
  state.adoptLimits.push(limits);
  if (state.adoptError !== undefined && state.lateRename === true) {
    state.lateMoves.push(() => {
      if (!state.workspaces.has(donorId) || state.workspaces.has(newLeaseId)) return;
      state.workspaces.delete(donorId);
      state.workspaces.add(newLeaseId);
    });
    return Promise.reject(state.adoptError);
  }
  if (state.adoptError !== undefined && state.renameLands !== true)
    return Promise.reject(state.adoptError);
  if (!state.workspaces.has(donorId) || state.workspaces.has(newLeaseId))
    return Promise.reject(new Error("workspace adoption refused"));
  state.workspaces.delete(donorId);
  state.workspaces.add(newLeaseId);
  if (state.adoptError !== undefined) return Promise.reject(state.adoptError);
  return Promise.resolve(`/workspace/${newLeaseId}`);
}

function childExit({ exitRc = 7 }: BackendState): IsolationExit {
  return { rc: exitRc, cpuS: 0, peakRssKiB: 0 };
}

async function inspection(state: BackendState): Promise<readonly InspectedEntry[]> {
  await state.onInspect?.();
  return state.inspected ?? [];
}

function completeInspection(state: BackendState): Promise<readonly InspectedEntry[]> {
  state.completeInspections += 1;
  return inspection(state);
}

function cleanUnit(state: BackendState, leaseId: string): Promise<void> {
  state.cleanups.push(leaseId);
  return state.failCleanup ? Promise.reject(new Error("unit cleanup failed")) : Promise.resolve();
}

function createFailure(state: BackendState, removeUnit: () => Promise<void>): Error {
  const failure = new Error("slot must be retired: test setup");
  return state.removableCreate ? Object.assign(failure, { removeUnit }) : failure;
}

function fakeBackend(state: BackendState): IsolationBackend {
  return {
    flavour: "linux-container",
    probe: (): Promise<BackendProbe> => Promise.resolve({ available: true, detail: "ready" }),
    offersGitImport: (kind): boolean =>
      state.gitImport !== undefined && (kind === "terminal" || kind === "scratch"),
    async createWorkspace(id): Promise<string> {
      state.beforeMkdir?.(id);
      if (state.failMkdir || state.workspaces.has(id)) {
        state.workspaces.add(id);
        throw new Error("workspace already exists");
      }
      state.workspaces.add(id);
      return await Promise.resolve(`/workspace/${id}`);
    },
    createLease(options: IsolationLeaseOptions): Promise<IsolationUnit> {
      const { leaseId, workspaceRoot } = options;
      state.leaseOptions.push(options);
      state.roots.push(workspaceRoot);
      const cleanup = (): Promise<void> => cleanUnit(state, leaseId);
      if (state.failCreate) return Promise.reject(createFailure(state, cleanup));
      // Each spawn gets its own exit, so a kill that ends one exec leaves the next one running.
      let exited = Promise.withResolvers<IsolationExit>();
      return Promise.resolve({
        ...(state.dependencies === undefined ? {} : { dependencies: state.dependencies }),
        ...(state.signal === undefined ? {} : { signal: state.signal }),
        ...(state.gitImport === undefined ? {} : { gitImport: state.gitImport }),
        workspaceApplier: {
          inspect: () => inspection(state),
          inspectComplete: () => completeInspection(state),
          removeEntries(paths): Promise<void> {
            state.entryRemovals.push([...paths]);
            return Promise.resolve();
          },
          installEntries(entries): Promise<void> {
            state.installed.push(...entries);
            return Promise.resolve();
          },
        },
        async spawn(options: IsolationSpawnOptions): Promise<IsolationChild> {
          const bytes = new Uint8Array(await new Response(options.stdin).arrayBuffer());
          state.received.push([...bytes]);
          exited = Promise.withResolvers<IsolationExit>();
          state.spawned.resolve(undefined);
          const exit = childExit(state);
          return {
            stdout: new Response(bytes).body ?? emptyStream(),
            stderr: emptyStream(),
            exited:
              state.spawnHold === undefined
                ? Promise.resolve(exit)
                : Promise.race([exited.promise, state.spawnHold.promise.then(() => exit)]),
          };
        },
        kill(id?: string): Promise<void> {
          state.stops.push(id ?? leaseId);
          exited.resolve({ rc: 137, cpuS: 0, peakRssKiB: 0 });
          return state.failStop ? Promise.reject(new Error("unit stop failed")) : Promise.resolve();
        },
        cleanup,
      });
    },
    hasUnfinishedWorkspacePublish: (id): Promise<boolean> => state.marker(id),
    async measureWorkspaceTree(id): Promise<WorkspaceTreeUsage | undefined> {
      await state.onMeasure?.(id);
      return state.workspaces.has(id) ? stash : undefined;
    },
    removeWorkspaceTree(id): Promise<void> {
      state.removals.push(id);
      state.workspaces.delete(id);
      return Promise.resolve();
    },
    revalidateWorkspace(request): Promise<WorkspaceRevalidation> {
      const revalidate = state.revalidate;
      return revalidate === undefined
        ? Promise.resolve({ verdict: "unproven", reason: "inspector-failed" })
        : revalidate(request);
    },
    async adoptWorkspaceTree(donorId, newLeaseId, slot?, limits?): Promise<string> {
      await state.beforeAdopt?.();
      return await adoptTree(state, donorId, newLeaseId, slot, limits);
    },
    quarantineWorkspaceTree(id): Promise<void> {
      if (state.quarantineError !== undefined && state.lateRename === true) {
        state.lateMoves.push(() => {
          if (state.quarantined.has(id) || !state.workspaces.delete(id)) return;
          state.quarantined.add(id);
        });
        return Promise.reject(state.quarantineError);
      }
      if (state.quarantineError !== undefined && state.renameLands !== true)
        return Promise.reject(state.quarantineError);
      if (!state.workspaces.delete(id)) return Promise.reject(new Error("no such workspace"));
      state.quarantined.add(id);
      if (state.quarantineError !== undefined) return Promise.reject(state.quarantineError);
      return Promise.resolve();
    },
    measureQuarantinedTree(id): Promise<WorkspaceTreeUsage | undefined> {
      return Promise.resolve(state.quarantined.has(id) ? stash : undefined);
    },
    removeQuarantinedTree(id): Promise<void> {
      state.quarantineRemovals.push(id);
      state.quarantined.delete(id);
      return Promise.resolve();
    },
    sweepWorkspaceStage(id): Promise<void> {
      state.sweeps.push(id);
      return Promise.resolve();
    },
    proveWorkspaceReclaim(id): Promise<void> {
      state.sweeps.push(id);
      return Promise.resolve();
    },
  };
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start: (controller): void => {
      controller.close();
    },
  });
}

export type ServiceConfig = ReturnType<typeof configure>;

export function configure(databasePath: string): {
  deps: NodeServiceDependencies;
  base: ReturnType<typeof fixture>;
  controls: BackendState;
  maintenance: Set<string>;
} {
  const base = fixture(databasePath);
  const controls: BackendState = {
    workspaces: new Set(),
    quarantined: new Set(),
    roots: [],
    stops: [],
    cleanups: [],
    removals: [],
    quarantineRemovals: [],
    sweeps: [],
    adoptions: [],
    leaseOptions: [],
    adoptSlots: [],
    adoptLimits: [],
    lateMoves: [],
    installed: [],
    completeInspections: 0,
    entryRemovals: [],
    received: [],
    spawned: Promise.withResolvers<undefined>(),
    failMkdir: false,
    failCreate: false,
    removableCreate: false,
    failCleanup: false,
    failStop: false,
    marker: () => Promise.resolve(false),
  };
  const backend = fakeBackend(controls);
  const maintenance = new Set<string>();
  const deps: NodeServiceDependencies = {
    ...base.deps,
    admission: {
      ...base.deps.admission,
      catalogue: () => ({
        ...catalogue(),
        classes: [
          {
            ...selectedClass,
            kind: controls.classKind ?? selectedClass.kind,
            network: {
              ...selectedClass.network,
              prepare: controls.classPrepareNetwork ?? selectedClass.network.prepare,
            },
            limits: { ...selectedClass.limits, outputMaxBytes: 1024 },
          },
        ],
      }),
    },
    execVerbs: () => offered(controls),
    resolveBackend: (flavour) => (flavour === backend.flavour ? backend : undefined),
    describeDataPlane: () => ({
      root: "/workspace",
      toolchains: { bun: ["1.4.3"] },
      implementedVerbs: offered(controls),
      ...(controls.dataPlanePrepareNetwork === undefined
        ? {}
        : { prepareNetwork: controls.dataPlanePrepareNetwork }),
    }),
    hasMaintenanceGrant: (client) => maintenance.has(client),
    allowedEnv: new Set(["CI"]),
    workspaceRetention: { retainS: 0, minRetainS: 0 },
  };
  return { deps, base, controls, maintenance };
}

type Grant = Extract<AcquireResponse, { ok: true }>;
export async function lease(
  service: NodeService,
  config: ServiceConfig,
  input: AcquireRequest = acquireInput,
): Promise<Grant> {
  const result = data(
    await service.control.acquire(config.base.auth(input, { client: input.client })),
  );
  if (!result.ok) throw new Error(result.reason);
  return result;
}

export async function setup(): Promise<
  ServiceConfig & {
    service: NodeService;
    path: string;
    [Symbol.asyncDispose](): Promise<void>;
  }
> {
  const db = temporaryDatabase();
  try {
    const config = configure(db.path);
    const service = await createNodeService(config.deps);
    return {
      ...config,
      service,
      path: db.path,
      async [Symbol.asyncDispose](): Promise<void> {
        await service.close();
        db[Symbol.dispose]();
      },
    };
  } catch (error) {
    db[Symbol.dispose]();
    throw error;
  }
}

type Reply = { sshExit: number; stdout: Buffer; stderr: string };
export async function exchange(
  service: NodeService,
  { execToken }: Grant,
  verb: DataPlaneVerb,
  args: unknown = {},
  body?: Uint8Array,
  clientId = "client",
): Promise<Reply> {
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  const sshExit = await service.handle({
    originalCommand: verb,
    clientId,
    stdin: new ReadableStream({
      start(controller): void {
        controller.enqueue(encode(`${JSON.stringify({ verb, execToken, args })}\n`));
        if (body !== undefined) controller.enqueue(body);
        controller.close();
      },
    }),
    stdout: (bytes) => {
      stdout.push(bytes);
    },
    stderr: (bytes) => {
      stderr.push(bytes);
    },
  });
  return { sshExit, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString() };
}

export async function ready(
  service: NodeService,
  grant: Grant,
  clientId = "client",
): Promise<void> {
  const planned = await exchange(
    service,
    grant,
    "sync-plan",
    { manifest: [] },
    undefined,
    clientId,
  );
  expect(planned).toMatchObject({ sshExit: 0, stderr: "" });
  const { planId, need, remove } = SyncPlanResponseSchema.parse(
    JSON.parse(planned.stdout.toString()),
  );
  expect({ need, remove }).toEqual({ need: [], remove: [] });
  const applied = await exchange(
    service,
    grant,
    "sync-apply",
    { planId, bytes: 1024 },
    new Uint8Array(1024),
    clientId,
  );
  expect(applied).toMatchObject({ sshExit: 0, stderr: "" });
  expect(applied.stdout.toString()).toBe('{"applied":0,"bytes":1024}\n');
}

export function run(
  service: NodeService,
  grant: Grant,
  id = "once",
  verb: "exec" | "run" = "exec",
): Promise<Reply> {
  return exchange(service, grant, verb, { ...execArgs, execId: id, stdin: "AAH+/w==" });
}

export function refused(
  reply: Reply,
  code: "lease_invalid" | "preempted" | "quota" | "reject" | "unavailable",
): void {
  expect(reply.sshExit).toBe(
    code === "lease_invalid" || code === "reject" || code === "quota" ? 65 : 69,
  );
  expect(decodeDataPlaneError(reply.stderr, reply.sshExit)).toMatchObject({ code });
  expect(reply.stderr).not.toContain("@@SANDBOX-RC");
}
