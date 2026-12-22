import type { DataPlaneVerb } from "@cell/contract";

import {
  AcquireResponseSchema,
  HelloRequestSchema,
  PrepareRequestSchema,
  ReleaseRequestSchema,
  SyncApplyRequestSchema,
  SyncPlanRequestSchema,
} from "@cell/contract";
import {
  buildCliAcquire,
  buildCliExec,
  type ClientGrant,
  parseHello,
  prepareArchive,
  type RunClientDependencies,
} from "@cell/sdk";

import {
  type ClientConfig,
  clientDependencies,
  type Clock,
  type Recorder,
  recorder,
} from "./harness.js";

export const roundVerbs = ["syncPlan", "syncApply", "prepare", "exec"] as const;
export type RoundVerb = (typeof roundVerbs)[number];

const wireVerb: Record<RoundVerb, DataPlaneVerb> = {
  syncPlan: "sync-plan",
  syncApply: "sync-apply",
  prepare: "prepare",
  exec: "exec",
};

export type SequentialRound = {
  readonly rc: number;
  readonly verbs: Partial<Record<RoundVerb, number>>;
  readonly exchanges: readonly DataPlaneVerb[];
  readonly childS?: number;
};

export type SequentialLease = {
  readonly rounds: readonly SequentialRound[];
  readonly releaseS?: number;
};

type Local = Awaited<ReturnType<RunClientDependencies["readLocal"]>>;
type Data = Awaited<ReturnType<RunClientDependencies["connect"]>>;
type Command = readonly [string, ...string[]];
type Round = {
  readonly data: Data;
  readonly grant: ClientGrant;
  readonly local: Local;
  readonly deps: RunClientDependencies;
  readonly record: Recorder;
};

function ignore(): void {
  // Child output is not measured here; the rc and the timed verbs are.
}

async function syncWorkspace({ data, grant, local }: Round): Promise<void> {
  const { snapshot } = local;
  const plan = await data.syncPlan(
    SyncPlanRequestSchema.parse({
      verb: "sync-plan",
      execToken: grant.execToken,
      args: { manifest: [...snapshot.manifest] },
    }),
  );
  const entries = new Map(snapshot.entries.map((entry) => [entry.path, entry]));
  const archive = prepareArchive(
    plan.need.map((path) => {
      const entry = entries.get(path);
      if (entry === undefined) throw new Error("Sequential plan needs a path the snapshot lacks");
      return entry;
    }),
  );
  await data.syncApply(
    SyncApplyRequestSchema.parse({
      verb: "sync-apply",
      execToken: grant.execToken,
      args: { planId: plan.planId, bytes: archive.bytes },
    }),
    archive.stream(),
  );
}

async function prepareDependencies({ data, grant, local }: Round): Promise<void> {
  const { lockfile, bunVersion } = local.snapshot;
  if (lockfile === undefined) return;
  if (bunVersion === undefined)
    throw new Error("Sequential prepare needs the snapshot Bun version");
  await data.prepare(
    PrepareRequestSchema.parse({
      verb: "prepare",
      execToken: grant.execToken,
      args: { lockfileDigest: lockfile.digest, bun: bunVersion, gitContext: null },
    }),
  );
}

function roundTimings(
  before: Recorder["verbs"],
  after: Recorder["verbs"],
  exchanges: readonly DataPlaneVerb[],
): Partial<Record<RoundVerb, number>> {
  const timings: Partial<Record<RoundVerb, number>> = {};
  for (const verb of roundVerbs) {
    if (exchanges.includes(wireVerb[verb]))
      timings[verb] = (after[verb] ?? 0) - (before[verb] ?? 0);
  }
  return timings;
}

function childOf({ childS }: Recorder): Pick<SequentialRound, "childS"> {
  return childS === undefined ? {} : { childS };
}

/**
 * One exec on the lease, preceded by its own sync and prepare as the CLI does for each check. An
 * exec ends the workspace's readiness, so the next exec is refused until a plan has been applied
 * again, and every exec takes a fresh id because a lease never accepts one twice.
 */
async function runRound(round: Round, command: Command): Promise<SequentialRound> {
  const { data, grant, local, deps, record } = round;
  const before = { ...record.verbs };
  const from = record.exchanges.length;
  delete record.childS;
  await syncWorkspace(round);
  await prepareDependencies(round);
  const { limits } = grant;
  const result = await data.exec(
    buildCliExec(
      "test",
      {
        verb: "exec",
        execToken: grant.execToken,
        args: {
          argv: [...command],
          cwd: ".",
          env: { ...local.allowlistedExecEnv },
          stdin: null,
          execId: deps.randomExecId(),
          timeoutS: limits.timeoutS,
          outputMaxBytes: limits.outputMaxBytes,
        },
      },
      limits.timeoutS,
    ),
  );
  const exchanges = record.exchanges.slice(from);
  return {
    rc: result.rc,
    verbs: roundTimings(before, record.verbs, exchanges),
    exchanges,
    ...childOf(record),
  };
}

async function acquire(deps: RunClientDependencies, local: Local): Promise<ClientGrant> {
  const { bunVersion } = local.snapshot;
  const reply = await deps.control.acquire(
    buildCliAcquire("test", {
      client: local.client,
      tag: "e2e-sequential",
      requirements: {
        ...(local.repoKey === "" ? {} : { repoKey: local.repoKey }),
        ...(bunVersion === undefined ? {} : { bun: bunVersion }),
      },
    }),
  );
  const grant = AcquireResponseSchema.parse(reply);
  if (!grant.ok) throw new Error("Sequential acquire refused: " + grant.reason);
  return grant;
}

/**
 * Scenario (b) of the reap measurement: `execs` execs of `command` on one lease, then release. The
 * lease is short enough that the SDK's renewal is not needed.
 */
export async function sequentialLease(
  worktree: string,
  config: ClientConfig,
  granted: Set<string>,
  execs: number,
  command: Command,
  clock?: Clock,
): Promise<SequentialLease> {
  const record = recorder(granted, undefined, clock);
  const deps = clientDependencies(config, { writeStdout: ignore, writeStderr: ignore }, record);
  const local = await deps.readLocal(worktree);
  const grant = await acquire(deps, local);
  const rounds: SequentialRound[] = [];
  try {
    const data = await deps.connect(grant);
    parseHello(
      await data.hello(
        HelloRequestSchema.parse({ verb: "hello", execToken: grant.execToken, args: {} }),
      ),
    );
    const round = { data, grant, local, deps, record };
    for (let index = 0; index < execs; index++) rounds.push(await runRound(round, command));
  } finally {
    const last = rounds.at(-1);
    await deps.control.release(
      ReleaseRequestSchema.parse({
        leaseId: grant.leaseId,
        ...(last === undefined ? {} : { outcome: { rc: last.rc, stage: "exec" } }),
      }),
    );
  }
  const releaseS = record.verbs.release;
  return { rounds, ...(releaseS === undefined ? {} : { releaseS }) };
}
