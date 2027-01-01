import type {
  DataPlaneVerb,
  ExecPhase,
  ExecPhaseTimings,
  RcTrailer,
  SyncPlanResponse,
} from "@cell/contract";
import type { ControlPlane, ControlResult, NodeService } from "@cell/node";

import { parseMarkers, parseRcTrailer } from "@cell/contract";
import {
  createClientDependencies,
  createExchangeConnect,
  type DataExchange,
  DeferError,
  runClient,
  type RunClientDependencies,
} from "@cell/sdk";
import { statSync } from "node:fs";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { phaseRoundingS, phaseSeries } from "./exec-phases.js";
import { bulkDirectory, commitFixture, fixtureFs } from "./fixture.js";

export const clientId = "e2e-client";
export const ciTotalP50MaxS = 5;
// The bound for a lease on a fresh workspace, where shared CI runners measure 0.6-0.9s of warm
// cell overhead. A lease that adopts a retained workspace also pays an adopting acquire and has
// its own bound, ciReuseCellOverheadP50MaxS. The operator soak keeps the strict production
// gates below.
export const ciCellOverheadP50MaxS = 1.5;
export const ciTotalP90MaxS = 10;
const productionP50MaxS = 1;
const productionP90MaxS = 1.5;
/**
 * Container lifecycles one run pays. A backend creates a lease's container at createLease and
 * prepare replaces it, so the default is two; a Linux backend opted into lazyLeaseContainer
 * pays one and passes that to overheadReport.
 */
const defaultLifecyclesPerRun = 2;
const discarded = 2;

const warmVerbs = [
  "acquire",
  "connect",
  "hello",
  "syncPlan",
  "syncApply",
  "prepare",
  "exec",
  "release",
] as const;
type WarmVerb = (typeof warmVerbs)[number];
type Verb = WarmVerb | "renew" | "signal";
type Timings = Partial<Record<Verb, number>>;

/**
 * Offsets into an append-only spawn record. `mark` is the only call allowed inside a timed span, so
 * it must stay O(1); `between` does the reading and parsing once the elapsed time is captured.
 * A call belongs to the span that holds the offset where it began, even if it completes later.
 */
export type SpawnSource = {
  readonly mark: () => number;
  readonly between: (from: number, to: number) => Promise<readonly string[]>;
};

/**
 * A monotonic clock in milliseconds. Real runs use `performance.now`; a test injects a fake so
 * measured spans do not depend on how long anything else takes.
 */
export type Clock = () => number;

const realClock: Clock = () => performance.now();

type SpawnSpan = { readonly verb: Verb; readonly from: number; readonly to: number };

export type Recorder = {
  readonly verbs: Timings;
  readonly exchanges: DataPlaneVerb[];
  readonly granted: Set<string>;
  readonly spawnSource?: SpawnSource;
  readonly clock: Clock;
  readonly spans: SpawnSpan[];
  childS?: number;
  execPhasesS?: ExecPhaseTimings;
  syncApplyBytes?: number;
  syncNeed?: readonly string[];
};

export type RunSample = {
  rc: number;
  stdout: string;
  stderr: string;
  totalS: number;
  verbs: Timings;
  exchanges: readonly DataPlaneVerb[];
  spawns?: Partial<Record<Verb, Record<string, number>>>;
  childS?: number;
  /** The exec's phases from the RC trailer, present only when the node puts them there. */
  execPhasesS?: ExecPhaseTimings;
  syncApplyBytes?: number;
  /** The paths the node's sync plan asked the client to transfer. */
  syncNeed?: readonly string[];
  cacheHit?: boolean;
};

export function recorder(
  granted = new Set<string>(),
  spawnSource?: SpawnSource,
  clock: Clock = realClock,
): Recorder {
  return {
    verbs: {},
    exchanges: [],
    granted,
    clock,
    spans: [],
    ...(spawnSource === undefined ? {} : { spawnSource }),
  };
}

async function time<T>(record: Recorder, verb: Verb, call: () => Promise<T>): Promise<T> {
  const from = record.spawnSource?.mark();
  const start = record.clock();
  try {
    return await call();
  } finally {
    record.verbs[verb] = (record.verbs[verb] ?? 0) + (record.clock() - start) / 1000;
    // Taken after the elapsed time is captured. Runs are sequential, so everything appended
    // between the two marks is this verb's own.
    if (from !== undefined && record.spawnSource !== undefined)
      record.spans.push({ verb, from, to: record.spawnSource.mark() });
  }
}

/** Parses the recorded spans. Call only after every measured elapsed time has been captured. */
export async function settleSpawns(
  record: Recorder,
): Promise<Partial<Record<Verb, Record<string, number>>> | undefined> {
  const source = record.spawnSource;
  if (source === undefined) return undefined;
  const spawns: Partial<Record<Verb, Record<string, number>>> = {};
  for (const { verb, from, to } of record.spans) {
    for (const subcommand of await source.between(from, to)) {
      const counts = (spawns[verb] ??= {});
      counts[subcommand] = (counts[subcommand] ?? 0) + 1;
    }
  }
  return spawns;
}

function unwrap<T>(reply: ControlResult<T>): T {
  if (!reply.ok) {
    throw new DeferError(
      reply.error.code === "INTERNAL_SERVER_ERROR" ? "transport" : "client_error",
    );
  }
  return structuredClone(reply.data);
}

export function controlAdapter(
  plane: Pick<ControlPlane, "acquire" | "release" | "renew">,
  bearer: string,
  record: Recorder,
): RunClientDependencies["control"] {
  return {
    acquire: (input) =>
      time(record, "acquire", async () => {
        const data = unwrap(await plane.acquire({ bearer, input }));
        if (data.ok) record.granted.add(data.leaseId);
        return data;
      }),
    renew: (input) =>
      time(record, "renew", async () => unwrap(await plane.renew({ bearer, input }))),
    release: (input) =>
      time(record, "release", async () => {
        unwrap(await plane.release({ bearer, input }));
      }),
  };
}

function execTrailer(stderr: string): RcTrailer | undefined {
  if (!stderr.endsWith("\n")) return undefined;
  return parseRcTrailer((stderr.slice(0, -1).split("\n").at(-1) ?? "") + "\n");
}

export function childSeconds(stderr: string): number | undefined {
  return execTrailer(stderr)?.secs;
}

export function nodeExchange(service: NodeService, client: string, record: Recorder): DataExchange {
  return async (verb, stdin) => {
    record.exchanges.push(verb);
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    // Passing stdin through lets the node verify EOF before replying to finite requests.
    const rc = await service.handle({
      clientId: client,
      originalCommand: verb,
      stdin,
      stdout: (bytes) => stdout.push(bytes.slice()),
      stderr: (bytes) => stderr.push(bytes.slice()),
    });
    const err = Buffer.concat(stderr);
    if (verb === "exec") {
      const trailer = execTrailer(err.toString());
      if (trailer !== undefined) record.childS = trailer.secs;
      if (trailer?.phases !== undefined) record.execPhasesS = trailer.phases;
    }
    return { rc, stdout: Buffer.concat(stdout), stderr: err };
  };
}

function timedConnect(
  connect: RunClientDependencies["connect"],
  record: Recorder,
): RunClientDependencies["connect"] {
  return async (grant) => {
    const data = await time(record, "connect", () => connect(grant));
    return {
      hello: (request) => time(record, "hello", () => data.hello(request)),
      syncPlan: async (request): Promise<SyncPlanResponse> => {
        const reply = await time(record, "syncPlan", () => data.syncPlan(request));
        record.syncNeed = reply.need;
        return reply;
      },
      syncApply: (request, archive): Promise<void> => {
        record.syncApplyBytes = request.args.bytes;
        return time(record, "syncApply", () => data.syncApply(request, archive));
      },
      prepare: (request) => time(record, "prepare", () => data.prepare(request)),
      exec: (request) => time(record, "exec", () => data.exec(request)),
      signal: (request) => time(record, "signal", () => data.signal(request)),
      exportPlan: (request) => data.exportPlan(request),
      exportRead: (request) => data.exportRead(request),
    };
  };
}

function unrefSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

export type ClientConfig = {
  service: NodeService;
  stateDir: string;
  bearer: string;
  /** The authenticated client the node sees on the data plane; defaults to the e2e client. */
  client?: string;
};
type Output = Pick<RunClientDependencies, "writeStdout" | "writeStderr">;

export function clientDependencies(
  { service, stateDir, bearer, client = clientId }: ClientConfig,
  output: Output,
  record: Recorder,
): RunClientDependencies {
  return {
    ...createClientDependencies({
      stateDir,
      fs: fixtureFs,
      nodes: [
        { endpoint: "https://node.example.com/trpc", bearer, spkiPin: "SHA256:" + "A".repeat(43) },
      ],
      sshBinary: "/usr/bin/ssh",
      identityFile: stateDir + "/unused-key",
      ...output,
      onSigterm: () => () => undefined,
    }),
    control: controlAdapter(service.control, bearer, record),
    connect: timedConnect(createExchangeConnect(nodeExchange(service, client, record)), record),
    sleep: unrefSleep,
  };
}

export async function recordRun(
  argv: readonly string[],
  config: ClientConfig,
  granted: Set<string>,
  spawnSource?: SpawnSource,
  clock: Clock = realClock,
): Promise<RunSample> {
  const record = recorder(granted, spawnSource, clock);
  let stdout = "";
  let stderr = "";
  const deps = clientDependencies(
    config,
    {
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: (text) => {
        stderr += text;
      },
    },
    record,
  );
  const start = clock();
  const rc = await runClient(argv, deps);
  const totalS = (clock() - start) / 1000;
  const spawns = await settleSpawns(record);
  const { cacheHit } = parseMarkers(stderr, rc);
  return {
    rc,
    stdout,
    stderr,
    totalS,
    verbs: record.verbs,
    exchanges: record.exchanges,
    ...(spawns === undefined ? {} : { spawns }),
    ...(record.childS === undefined ? {} : { childS: record.childS }),
    ...(record.execPhasesS === undefined ? {} : { execPhasesS: record.execPhasesS }),
    ...(record.syncApplyBytes === undefined ? {} : { syncApplyBytes: record.syncApplyBytes }),
    ...(record.syncNeed === undefined ? {} : { syncNeed: record.syncNeed }),
    ...(cacheHit === undefined ? {} : { cacheHit }),
  };
}

export function cli(
  worktree: string,
  checkClass: "test" | "typecheck" | "lint" | "build",
  command: readonly [string, ...string[]],
  timeoutS?: number,
): string[] {
  return [
    "run",
    "--worktree",
    worktree,
    "--cwd",
    ".",
    "--class",
    checkClass,
    "--local",
    "defer",
    "--shadow",
    "never",
    ...(timeoutS === undefined ? [] : ["--timeout", String(timeoutS)]),
    "--tag",
    "e2e",
    "--",
    ...command,
  ];
}

export function percentile(values: readonly number[], q: number): number {
  const rank = values.toSorted((a, b) => a - b)[Math.ceil(q * values.length) - 1];
  if (rank === undefined) throw new RangeError("No sample at the requested rank");
  return rank;
}

function roundS(value: number): number {
  return Math.round(value * 1000) / 1000;
}

type Stats = { p50S: number; p90S: number; maxS: number };
type Baseline = { cycleS: number; execS: number };
type Host = { parallelism: number; podman: string };
// v2 keeps every v1 field with the same meaning and adds the p90 overhead number, the two
// p90 gates and the per-verb podman spawn counts. execPhases is optional and appears only when
// the node puts exec phase timings in the RC trailer, so an untimed run's report is unchanged.
type OverheadReport = {
  schema: "cell-e2e-overhead/v2";
  samples: number;
  discarded: number;
  verbs: Record<string, Stats>;
  execOverheadS: Stats;
  childS: Stats;
  totalS: Stats;
  syncApplyBytes: number;
  baseline: Baseline & { lifecyclesPerRun: number };
  cellOverheadP50S: number;
  cellOverheadP90S: number;
  podmanSpawns?: Partial<Record<WarmVerb, Record<string, number>>>;
  execPhases?: ExecPhaseStats;
  gates: {
    ciTotalP50MaxS: number;
    ciCellOverheadP50MaxS: number;
    ciTotalP90MaxS: number;
    productionP50MaxS: number;
    productionP90MaxS: number;
    productionGateMet: boolean;
    productionP90GateMet: boolean;
  };
  host: Host;
};

type ExecPhaseStats = {
  tolerancePerPhaseS: number;
  rows: number;
  rowsOutsideTolerance: number;
  phaseSumS: Stats;
  execResidualS: Stats;
  phases: Partial<Record<ExecPhase, Stats>>;
};

function stats(values: readonly number[]): Stats {
  return {
    p50S: roundS(percentile(values, 0.5)),
    p90S: roundS(percentile(values, 0.9)),
    maxS: roundS(percentile(values, 1)),
  };
}

function metric(value: number | undefined, name: string): number {
  if (value === undefined) throw new Error("Missing warm-run measurement: " + name);
  return value;
}

function metricPhases(value: ExecPhaseTimings | undefined): ExecPhaseTimings {
  if (value === undefined) throw new Error("Missing warm-run measurement: execPhasesS");
  return value;
}

function warmSpawns(
  warm: readonly RunSample[],
): Partial<Record<WarmVerb, Record<string, number>>> | undefined {
  if (!warm.some((sample) => sample.spawns !== undefined)) return undefined;
  const spawns: Partial<Record<WarmVerb, Record<string, number>>> = {};
  for (const verb of warmVerbs) {
    const names = new Set<string>();
    for (const sample of warm) {
      for (const name of Object.keys(sample.spawns?.[verb] ?? {})) {
        names.add(name);
      }
    }
    spawns[verb] = Object.fromEntries(
      [...names].sort().map((name) => [
        name,
        percentile(
          warm.map((sample) => sample.spawns?.[verb]?.[name] ?? 0),
          0.5,
        ),
      ]),
    );
  }
  return spawns;
}

function warmPhases(warm: readonly RunSample[]): ExecPhaseStats | undefined {
  if (!warm.some((sample) => sample.execPhasesS !== undefined)) return undefined;
  const series = phaseSeries(
    warm.map((sample) => ({
      execS: metric(sample.verbs.exec, "exec"),
      phasesS: metricPhases(sample.execPhasesS),
    })),
  );
  return {
    tolerancePerPhaseS: phaseRoundingS,
    rows: series.rows,
    rowsOutsideTolerance: series.rowsOutsideTolerance,
    phaseSumS: stats(series.phaseSumS),
    execResidualS: stats(series.execResidualS),
    phases: Object.fromEntries(
      Object.entries(series.phases).map(([phase, values]) => [phase, stats(values)]),
    ),
  };
}

export function overheadReport(
  samples: readonly RunSample[],
  baseline: Baseline,
  host: Host,
  lifecyclesPerRun = defaultLifecyclesPerRun,
): OverheadReport {
  const warm = samples.slice(discarded);
  const verbs = Object.fromEntries(
    warmVerbs.map((verb) => [verb, stats(warm.map((sample) => metric(sample.verbs[verb], verb)))]),
  );
  const child = warm.map((sample) => metric(sample.childS, "childS"));
  const execOverhead = warm.map(
    (sample, index) => metric(sample.verbs.exec, "exec") - metric(child[index], "childS"),
  );
  const totalS = stats(warm.map((sample) => sample.totalS));
  const podmanSpawns = warmSpawns(warm);
  const execPhases = warmPhases(warm);
  return {
    schema: "cell-e2e-overhead/v2",
    samples: warm.length,
    discarded,
    verbs,
    execOverheadS: stats(execOverhead),
    childS: stats(child),
    totalS,
    syncApplyBytes: percentile(
      warm.map((sample) => metric(sample.syncApplyBytes, "syncApplyBytes")),
      0.5,
    ),
    baseline: {
      cycleS: roundS(baseline.cycleS),
      execS: roundS(baseline.execS),
      lifecyclesPerRun,
    },
    cellOverheadP50S: roundS(totalS.p50S - (lifecyclesPerRun * baseline.cycleS + baseline.execS)),
    cellOverheadP90S: roundS(totalS.p90S - (lifecyclesPerRun * baseline.cycleS + baseline.execS)),
    ...(podmanSpawns === undefined ? {} : { podmanSpawns }),
    ...(execPhases === undefined ? {} : { execPhases }),
    gates: {
      ciTotalP50MaxS,
      ciCellOverheadP50MaxS,
      ciTotalP90MaxS,
      productionP50MaxS,
      productionP90MaxS,
      productionGateMet: totalS.p50S < productionP50MaxS,
      productionP90GateMet: totalS.p90S < productionP90MaxS,
    },
    host,
  };
}

/** First positional after argv0 and the global flags: --root/--runroot take a value, other --flags stand alone. */
export function podmanSubcommand(argv: readonly string[]): string | undefined {
  let index = 1;
  while (index < argv.length) {
    const token = argv[index];
    if (token === "--root" || token === "--runroot") {
      index += 2;
    } else if (token?.startsWith("--") !== true) {
      return token;
    } else {
      index += 1;
    }
  }
  return undefined;
}

function lineSubcommands(text: string): readonly string[] {
  const subcommands: string[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    const subcommand = podmanSubcommand(line.split("\0").filter((part) => part.length > 0));
    if (subcommand !== undefined) subcommands.push(subcommand);
  }
  return subcommands;
}

const newline = 10;
const tailChunk = 4096;

async function readBytes(log: string, from: number, to: number): Promise<Buffer> {
  return Buffer.from(await Bun.file(log).slice(from, to).arrayBuffer());
}

// Reads only [from, to), plus the rest of a line still being written at `to` and the one byte
// before `from` that says whether `from` starts a line. A line whose first byte lies in the span
// is the span's, even when the wrapper finishes it afterwards.
async function spanSubcommands(log: string, from: number, to: number): Promise<readonly string[]> {
  if (to <= from) return [];
  const lead = from > 0 ? 1 : 0;
  let bytes = await readBytes(log, from - lead, to);
  let position = to;
  while (bytes.at(-1) !== newline) {
    const chunk = await readBytes(log, position, position + tailChunk);
    if (chunk.length === 0) break;
    position += chunk.length;
    const end = chunk.indexOf(newline);
    bytes = Buffer.concat([bytes, end === -1 ? chunk : chunk.subarray(0, end + 1)]);
  }
  if (lead === 1) {
    const lineEnd = bytes[0] === newline ? 0 : bytes.indexOf(newline);
    bytes = lineEnd === -1 ? Buffer.alloc(0) : bytes.subarray(lineEnd + 1);
  }
  return lineSubcommands(bytes.toString("utf8"));
}

export async function podmanSpawnLog(
  dir: string,
  realPodman: string,
): Promise<{ path: string; source: SpawnSource }> {
  await mkdir(dir, { recursive: true });
  const log = join(dir, "calls.log");
  const path = join(dir, "podman");
  // The wrapper logs its own argv (NUL-separated, one invocation per line) then execs real podman.
  // The log starts empty so a reused directory cannot mix calls from an earlier run.
  await writeFile(log, "");
  await writeFile(
    path,
    "#!/bin/sh\n" +
      "{ printf '%s\\0' \"$0\" \"$@\"; printf '\\n'; } >> '" +
      log +
      "'\n" +
      "exec '" +
      realPodman +
      '\' "$@"\n',
  );
  await chmod(path, 0o755);
  return {
    path,
    source: {
      mark: (): number => statSync(log).size,
      between: (from, to) => spanSubcommands(log, from, to),
    },
  };
}

export type TwoLeaseRun = {
  rc: number;
  totalS: number;
  syncApplyBytes?: number;
  syncNeed?: readonly string[];
  spawns?: Partial<Record<Verb, Record<string, number>>>;
};

export type TwoLeaseReport = {
  schema: "cell-e2e-two-lease/v1";
  files: number;
  leases: [TwoLeaseRun, TwoLeaseRun];
};

function leaseRun(sample: RunSample): TwoLeaseRun {
  return {
    rc: sample.rc,
    totalS: sample.totalS,
    ...(sample.syncApplyBytes === undefined ? {} : { syncApplyBytes: sample.syncApplyBytes }),
    ...(sample.syncNeed === undefined ? {} : { syncNeed: sample.syncNeed }),
    ...(sample.spawns === undefined ? {} : { spawns: sample.spawns }),
  };
}

export async function twoLeaseScenario(
  worktree: string,
  config: ClientConfig,
  granted: Set<string>,
  spawnSource?: SpawnSource,
  clock: Clock = realClock,
): Promise<TwoLeaseReport> {
  const run = (): Promise<RunSample> =>
    recordRun(cli(worktree, "test", ["/bin/true"]), config, granted, spawnSource, clock);
  const first = await run();
  const bulk = join(worktree, bulkDirectory);
  const names = (await readdir(bulk)).sort();
  const changed = names[0];
  if (changed === undefined) throw new Error("Two-lease scenario found no bulk files");
  await writeFile(join(bulk, changed), "changed\n");
  await commitFixture(worktree, "change one bulk file");
  const second = await run();
  return {
    schema: "cell-e2e-two-lease/v1",
    files: names.length,
    leases: [leaseRun(first), leaseRun(second)],
  };
}
