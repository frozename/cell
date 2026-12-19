import type { DataPlaneVerb } from "@cell/contract";
import type { ControlPlane, ControlResult, NodeService } from "@cell/node";

import { parseMarkers } from "@cell/contract";
import {
  createClientDependencies,
  createExchangeConnect,
  type DataExchange,
  DeferError,
  runClient,
  type RunClientDependencies,
} from "@cell/sdk";
import { readFileSync } from "node:fs";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { bulkDirectory, commitFixture, fixtureFs } from "./fixture.js";

export const clientId = "e2e-client";
export const ciTotalP50MaxS = 5;
// Shared CI runners measure 1.0-1.4s of warm cell overhead; the operator
// soak keeps the strict production gates below.
export const ciCellOverheadP50MaxS = 1.5;
export const ciTotalP90MaxS = 10;
const productionP50MaxS = 1;
const productionP90MaxS = 1.5;
const lifecyclesPerRun = 2;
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

export type SpawnSource = { readonly read: () => readonly string[] };

type Recorder = {
  readonly verbs: Timings;
  readonly exchanges: DataPlaneVerb[];
  readonly granted: Set<string>;
  readonly spawnSource?: SpawnSource;
  spawns?: Partial<Record<Verb, Record<string, number>>>;
  childS?: number;
  syncApplyBytes?: number;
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
  syncApplyBytes?: number;
  cacheHit?: boolean;
};

export function recorder(granted = new Set<string>(), spawnSource?: SpawnSource): Recorder {
  return {
    verbs: {},
    exchanges: [],
    granted,
    ...(spawnSource === undefined ? {} : { spawnSource, spawns: {} }),
  };
}

async function time<T>(record: Recorder, verb: Verb, call: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const spawnsBefore = record.spawnSource?.read().length;
  try {
    return await call();
  } finally {
    record.verbs[verb] = (record.verbs[verb] ?? 0) + (performance.now() - start) / 1000;
    if (spawnsBefore !== undefined) {
      // Runs are sequential, so everything appended between the verb's start and end is its own.
      for (const subcommand of record.spawnSource?.read().slice(spawnsBefore) ?? []) {
        const counts = ((record.spawns ??= {})[verb] ??= {});
        counts[subcommand] = (counts[subcommand] ?? 0) + 1;
      }
    }
  }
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

export function childSeconds(stderr: string): number | undefined {
  const line = stderr.replace(/\n$/u, "").split("\n").at(-1) ?? "";
  const fields = line.split(" ");
  const [prefix, rc, secs, cpuS, rss] = fields;
  const decimal = /^(?:\d+|\d+\.\d+)$/u;
  if (
    fields.length !== 5 ||
    prefix !== "@@SANDBOX-RC" ||
    rc === undefined ||
    !/^\d+$/u.test(rc) ||
    secs === undefined ||
    !decimal.test(secs) ||
    cpuS === undefined ||
    !decimal.test(cpuS) ||
    rss === undefined ||
    !/^\d+@@$/u.test(rss)
  )
    return undefined;
  return Number(secs);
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
      const seconds = childSeconds(err.toString());
      if (seconds !== undefined) record.childS = seconds;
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
      syncPlan: (request) => time(record, "syncPlan", () => data.syncPlan(request)),
      syncApply: (request, archive): Promise<void> => {
        record.syncApplyBytes = request.args.bytes;
        return time(record, "syncApply", () => data.syncApply(request, archive));
      },
      prepare: (request) => time(record, "prepare", () => data.prepare(request)),
      exec: (request) => time(record, "exec", () => data.exec(request)),
      signal: (request) => time(record, "signal", () => data.signal(request)),
    };
  };
}

function unrefSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

type ClientConfig = { service: NodeService; stateDir: string; bearer: string };
type Output = Pick<RunClientDependencies, "writeStdout" | "writeStderr">;

function clientDependencies(
  { service, stateDir, bearer }: ClientConfig,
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
    connect: timedConnect(createExchangeConnect(nodeExchange(service, clientId, record)), record),
    sleep: unrefSleep,
  };
}

export async function recordRun(
  argv: readonly string[],
  config: ClientConfig,
  granted: Set<string>,
  spawnSource?: SpawnSource,
): Promise<RunSample> {
  const record = recorder(granted, spawnSource);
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
  const start = performance.now();
  const rc = await runClient(argv, deps);
  const totalS = (performance.now() - start) / 1000;
  const { cacheHit } = parseMarkers(stderr, rc);
  return {
    rc,
    stdout,
    stderr,
    totalS,
    verbs: record.verbs,
    exchanges: record.exchanges,
    ...(record.spawns === undefined ? {} : { spawns: record.spawns }),
    ...(record.childS === undefined ? {} : { childS: record.childS }),
    ...(record.syncApplyBytes === undefined ? {} : { syncApplyBytes: record.syncApplyBytes }),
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
// p90 gates and the per-verb podman spawn counts.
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

export function overheadReport(
  samples: readonly RunSample[],
  baseline: Baseline,
  host: Host,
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

function spawnLogSubcommands(log: string): readonly string[] {
  let text: string;
  try {
    text = readFileSync(log, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const subcommands: string[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    const subcommand = podmanSubcommand(line.split("\0").filter((part) => part.length > 0));
    if (subcommand !== undefined) subcommands.push(subcommand);
  }
  return subcommands;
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
      read: (): readonly string[] => spawnLogSubcommands(log),
    },
  };
}

export type TwoLeaseRun = {
  rc: number;
  totalS: number;
  syncApplyBytes?: number;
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
    ...(sample.spawns === undefined ? {} : { spawns: sample.spawns }),
  };
}

export async function twoLeaseScenario(
  worktree: string,
  config: ClientConfig,
  granted: Set<string>,
  spawnSource?: SpawnSource,
): Promise<TwoLeaseReport> {
  const run = (): Promise<RunSample> =>
    recordRun(cli(worktree, "test", ["/bin/true"]), config, granted, spawnSource);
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
