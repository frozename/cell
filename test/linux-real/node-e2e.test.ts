import type { IsolationBackend } from "@cell/executor";
import type { NodeService } from "@cell/node";

import { backendsForPlatform } from "@cell/backends";
import { formatDeferMarker, formatTimeoutMarker, parseMarkers } from "@cell/contract";
import { readEnv } from "@cell/executor";
import { createNodeService } from "@cell/node";
import { interpretExit } from "@cell/sdk";
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

import {
  realPodmanGate,
  realPodmanTest,
} from "../../packages/backends/test/linux-real/preflight.js";
import { phaseCorpusFailures } from "../e2e/exec-phases.js";
import {
  type FixtureRegistry,
  openFixtureRegistry,
  tarballPaths,
  tempDirectory,
  writeClientState,
  writeFixtureRepo,
  writeManyFiles,
} from "../e2e/fixture.js";
import {
  ciCellOverheadP50MaxS,
  ciTotalP50MaxS,
  ciTotalP90MaxS,
  cli,
  clientId,
  overheadReport,
  podmanSpawnLog,
  recordRun,
  type RunSample,
  type SpawnSource,
} from "../e2e/harness.js";
import {
  captureLeafTimings,
  leafModes,
  leafPathReport,
  type LeafRound,
  leafRound,
} from "../e2e/leaf-path.js";
import {
  createIssuer,
  directControl,
  fetchResidue,
  gc,
  measurePodmanBaseline,
  nodeDependencies,
  podman,
  resolveImage,
} from "../e2e/node.js";
import {
  captureReapTimings,
  type ReapCapture,
  type ReapTiming,
  sequentialReport,
  singleExecReport,
  withReap,
} from "../e2e/reap-report.js";
import { runCleanups, startReuseNode } from "../e2e/reuse-node.js";
import { oneFileArchiveBytes, reuseCiFailures, reuseReport, reuseSeries } from "../e2e/reuse.js";
import { sequentialLease, type SequentialLease } from "../e2e/sequential.js";
import { assertWorkspaceRootClean } from "../e2e/workspace-root.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const cacheRoot = join(root, "dependency-cache");
const home = join(root, "podman/home");
const configHome = join(root, "podman/config");
const containersConfig = join(root, "podman/containers.conf");
const podmanCommand = podman({ root, home, configHome, containersConfig });
const granted = new Set<string>();
const passCommand = ["bun", "test", "./checks/pass.test.ts"] as const;
const timeoutCommand = ["sleep", "30"] as const;
const leaseTimeout = 120_000;
// Scenario (b) of the reap measurement: ten repeat execs, the sample count of scenario (a).
const sequentialLeases = 2;
const sequentialExecs = 6;
// The leaf path scenario keeps ten rounds after two discarded ones, as scenario (a) does, on a
// unit of the size the e2e node's check class gives its leases.
const leafRounds = 12;
const leafDiscarded = 2;
const leafLimits = {
  memGiB: 2,
  cpuPct: 200,
  pids: 256,
  timeoutS: 120,
  outputMaxBytes: 1_048_576,
};

let worktree: string;
let stateDir: string;
let service: NodeService;
let backend: IsolationBackend;
let registry: FixtureRegistry;
let bearer: string;
let spawnSource: SpawnSource;
let reapCapture: ReapCapture;
let image: string;
let initialFetchResidue: string[];
let coldDownloads: number[];
let closeRegistry: (() => Promise<void>) | undefined;
let closeService: (() => Promise<void>) | undefined;
const temporaryPaths: string[] = [];

beforeAll(async () => {
  if (!ready) return;
  reapCapture = captureReapTimings();
  // The root outlives each run and this run's GC cannot collect an earlier run's leases: fail here, not at the GC test.
  await assertWorkspaceRootClean(workspaceRoot);
  for (const path of [workspaceRoot, dependencyRoot, home, configHome])
    await mkdir(path, { recursive: true });
  await writeFile(containersConfig, '[engine]\ncgroup_manager = "systemd"\n');
  image = await resolveImage(podmanCommand);
  registry = await openFixtureRegistry();
  closeRegistry = (): Promise<void> => registry.close();
  worktree = await tempDirectory("worktree");
  temporaryPaths.push(worktree);
  stateDir = await tempDirectory("state");
  temporaryPaths.push(stateDir);
  await writeFixtureRepo(worktree, registry, { lockfile: true });
  await writeClientState(stateDir, worktree, clientId);
  initialFetchResidue = await fetchResidue();

  const spawnLog = await podmanSpawnLog(join(root, "podman-log"), "/usr/bin/podman");
  spawnSource = spawnLog.source;
  const [linux] = backendsForPlatform("linux", {
    root,
    workspaceRoot,
    dependencyRoot,
    dependencyCacheRoot: cacheRoot,
    home,
    configHome,
    containersConfig,
    imageAllowlist: [image],
    envAllowlist: [],
    // Opted in explicitly: the default creates at createLease, and this test measures the saving.
    lazyLeaseContainer: true,
    podmanPath: spawnLog.path,
    registry: { default: registry.home + "/", scopes: {}, auth: {} },
  });
  if (linux === undefined) throw new Error("Missing Linux backend");
  backend = linux;
  const issuer = createIssuer();
  service = await createNodeService(
    nodeDependencies(
      {
        backend,
        databasePath: join(stateDir, "node.db"),
        prepare: "registry",
        // Every run's trailer carries its exec phases, so the overhead report holds the phase corpus.
        execTimings: "trailer",
      },
      issuer,
    ),
  );
  closeService = (): Promise<void> => service.close();
  bearer = issuer.issue(clientId);
}, 180_000);

async function closeResources(): Promise<void> {
  try {
    await closeService?.();
  } finally {
    await closeRegistry?.();
  }
}

afterAll(async () => {
  if (!ready) return;
  reapCapture.restore();
  try {
    await closeResources();
  } finally {
    try {
      await podmanCommand(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", cacheRoot]);
    } finally {
      await Promise.all(temporaryPaths.map((path) => rm(path, { force: true, recursive: true })));
    }
  }
}, leaseTimeout);

function run(
  command: readonly [string, ...string[]],
  checkClass: "test" | "lint" = "test",
  timeoutS?: number,
): Promise<RunSample> {
  return recordRun(
    cli(worktree, checkClass, command, timeoutS),
    { service, stateDir, bearer },
    granted,
    spawnSource,
  );
}

function downloadCounts(): number[] {
  return tarballPaths.map((path) => registry.count(path));
}

// Kills: skipping cold prepare, reporting the miss as a hit, or exposing an incomplete dependency graph.
test(
  "cold prepare fetches the transitive graph and Bun tests pass",
  async () => {
    const before = downloadCounts();
    const result = await run(passCommand);
    expect(result).toMatchObject({
      rc: 0,
      cacheHit: false,
      exchanges: ["hello", "sync-plan", "sync-apply", "prepare", "exec"],
    });
    expect(interpretExit(result.rc, result.stderr, "test")).toEqual({ ran: true, timedOut: false });
    expect(result.stdout + result.stderr).toContain("1 pass");
    coldDownloads = downloadCounts();
    for (const [index, count] of before.entries())
      expect(coldDownloads[index]).toBeGreaterThan(count);
  },
  leaseTimeout,
);

// Kills: filling again on a warm hit or reporting a verified cache entry as a miss.
test(
  "warm prepare is a hit and does not fetch either tarball again",
  async () => {
    expect(await run(passCommand)).toMatchObject({ rc: 0, cacheHit: true });
    expect(downloadCounts()).toEqual(coldDownloads);
  },
  leaseTimeout,
);

// Kills: treating a nonzero child exit as infrastructure refusal or dropping child output.
test(
  "a failing Bun test returns rc 1 as a completed run",
  async () => {
    const result = await run(["bun", "test", "./checks/fail.test.ts"]);
    expect(result).toMatchObject({ rc: 1, cacheHit: true });
    expect(interpretExit(result.rc, result.stderr, "test")).toEqual({ ran: true, timedOut: false });
    expect(result.stdout + result.stderr).toContain("1 fail");
  },
  leaseTimeout,
);

// Kills: ignoring the CLI timeout, losing its marker, or returning a refusal instead of a timed-out execution.
test(
  "sleep is stopped at the requested two-second timeout",
  async () => {
    const result = await run(timeoutCommand, "test", 2);
    expect(result.rc).toBe(124);
    expect(result.stderr.endsWith(formatTimeoutMarker(timeoutCommand, 2) + "\n")).toBe(true);
    expect(parseMarkers(result.stderr, result.rc).marker).toEqual({ kind: "timeout" });
    expect(interpretExit(result.rc, result.stderr, "test")).toEqual({ ran: true, timedOut: true });
    expect(result.totalS).toBeLessThan(20);
  },
  leaseTimeout,
);

// Kills: treating lint rc 2 as a refusal or remapping it to rc 1.
test(
  "lint rc 2 is a completed run",
  async () => {
    const result = await run(["/bin/sh", "-c", "exit 2"], "lint");
    expect(result.rc).toBe(2);
    expect(interpretExit(result.rc, result.stderr, "lint")).toEqual({ ran: true, timedOut: false });
  },
  leaseTimeout,
);

// Kills: dispatching work against a full pool, omitting the admission wait, or emitting the wrong refusal.
test("a held slot yields ConcurrencyCap after the SDK admission wait", async () => {
  const control = directControl(service, bearer, granted);
  const hold = await control.acquire("e2e-hold");
  try {
    const result = await run(["/bin/true"]);
    expect(result).toMatchObject({
      rc: 75,
      stderr: formatDeferMarker("ConcurrencyCap") + "\n",
      exchanges: [],
    });
    expect(parseMarkers(result.stderr, result.rc).marker).toEqual({
      kind: "defer",
      reason: "ConcurrencyCap",
    });
    expect(interpretExit(result.rc, result.stderr, "test").ran).toBe(false);
    expect(result.totalS).toBeGreaterThanOrEqual(4.5);
    expect(result.totalS).toBeLessThan(15);
    expect(result.verbs.release).toBeUndefined();
  } finally {
    await control.release(hold);
  }
}, 30_000);

// Kills: warming by re-fetching, adding renewals, regressing warm latency beyond either CI bound, or exec phases that are missing or exceed the client's exec span.
test("warm runs publish overhead before checking the CI bounds", async () => {
  const baseline = await measurePodmanBaseline(podmanCommand, image);
  const samples: RunSample[] = [];
  const reaps: (readonly ReapTiming[])[] = [];
  // One reap follows the exec; its line exists only when CELL_REAP_TIMINGS is set.
  const reapsExpected = readEnv("CELL_REAP_TIMINGS") === undefined ? 0 : 1;
  for (let index = 0; index < 12; index++) {
    const { value: result, reap } = await withReap(reapCapture, reapsExpected, () =>
      run(["/bin/true"]),
    );
    reaps.push(reap);
    expect(result).toMatchObject({ rc: 0, cacheHit: true });
    expect(result.verbs.renew).toBeUndefined();
    samples.push(result);
  }
  const host = {
    parallelism: availableParallelism(),
    podman: (await podmanCommand(["--version"])).trim(),
  };
  const report = overheadReport(samples, baseline, host, 1);
  const eagerModel = overheadReport(samples, baseline, host);
  const json = JSON.stringify(report);
  await writeFile(join(tmpdir(), "e2e-overhead.json"), json + "\n");
  console.error("E2E_OVERHEAD_JSON " + json);
  // Report only: the reap stage numbers have no bound, so nothing below depends on them.
  const single = JSON.stringify(singleExecReport(report, reaps.slice(report.discarded).flat()));
  await writeFile(join(tmpdir(), "e2e-reap-single.json"), single + "\n");
  console.error("E2E_REAP_SINGLE_JSON " + single);
  // The same samples under the default two-lifecycle model, so a reader sees both numbers.
  console.error(
    `E2E_PREPARE_P50 ci-linux lazy-create prepareP50S=${String(report.verbs["prepare"]?.p50S)} ` +
      `overheadP50S(one lifecycle, opted in)=${String(report.cellOverheadP50S)} ` +
      `overheadP50S(two lifecycles, default model)=${String(eagerModel.cellOverheadP50S)}`,
  );
  expect(phaseCorpusFailures(report)).toEqual([]);
  expect(report.totalS.p50S).toBeLessThanOrEqual(ciTotalP50MaxS);
  expect(report.totalS.p90S).toBeLessThanOrEqual(ciTotalP90MaxS);
  expect(report.cellOverheadP50S).toBeLessThanOrEqual(ciCellOverheadP50MaxS);
  for (const sample of samples) {
    expect(sample.spawns?.acquire?.["create"] ?? 0).toBe(0);
    const created =
      (sample.spawns?.acquire?.["create"] ?? 0) +
      (sample.spawns?.prepare?.["create"] ?? 0) +
      (sample.spawns?.exec?.["create"] ?? 0);
    expect(created).toBe(1);
  }
}, 240_000);

// Kills: repeating an exec on a lease without its own sync, skipping prepare before a repeat exec, or acquiring a lease per exec.
test("several execs on one lease publish the repeat-exec timings", async () => {
  const leases: SequentialLease[] = [];
  const reaps: ReapTiming[] = [];
  // Every exec ends with one reap; release after the last exec removes the unit instead.
  const reapsExpected = readEnv("CELL_REAP_TIMINGS") === undefined ? 0 : sequentialExecs;
  const before = granted.size;
  for (let index = 0; index < sequentialLeases; index++) {
    const { value, reap } = await withReap(reapCapture, reapsExpected, () =>
      sequentialLease(worktree, { service, stateDir, bearer }, granted, sequentialExecs, [
        "/bin/true",
      ]),
    );
    leases.push(value);
    reaps.push(...reap);
  }
  expect(granted.size - before).toBe(sequentialLeases);
  for (const lease of leases) {
    expect(lease.rounds.map(({ rc, exchanges }) => ({ rc, exchanges }))).toEqual(
      Array.from({ length: sequentialExecs }, () => ({
        rc: 0,
        exchanges: ["sync-plan", "sync-apply", "prepare", "exec"],
      })),
    );
  }
  // Report only: the reap stage numbers have no bound, so nothing below depends on them.
  const json = JSON.stringify(sequentialReport(leases, reaps));
  await writeFile(join(tmpdir(), "e2e-reap-sequential.json"), json + "\n");
  console.error("E2E_REAP_SEQUENTIAL_JSON " + json);
}, 240_000);

// Kills: leaving live leases, retained workspaces, containers, staged fills, or fetch controls after release and GC.
test(
  "GC removes every released lease workspace and leaves only the published dependency entry",
  async () => {
    const priorLeases = granted.size;
    expect(priorLeases).toBe(18 + sequentialLeases);
    const control = directControl(service, bearer, granted);
    const lease = await control.acquire("e2e-gc");
    try {
      expect((await gc(service, lease)).removed).toBe(priorLeases);
    } finally {
      await control.release(lease);
    }
    // GC cannot collect its own live workspace, so remove that tree after releasing its lease.
    if (backend.removeWorkspaceTree === undefined) throw new Error("Missing workspace removal");
    await backend.removeWorkspaceTree(lease.leaseId);
    await service.close();

    const containers: unknown = JSON.parse(await podmanCommand(["ps", "-a", "--format", "json"]));
    expect(containers).toEqual([]);
    // The backend keeps .stage as its permanent shared workspace staging directory.
    expect(await readdir(workspaceRoot)).toEqual([".stage"]);
    expect(await readdir(join(workspaceRoot, ".stage"))).toEqual([]);
    expect(await readdir(join(cacheRoot, "staging"))).toEqual([]);
    const namespaces = await readdir(join(cacheRoot, "entries"));
    expect(namespaces).toHaveLength(1);
    for (const namespace of namespaces)
      expect(await readdir(join(cacheRoot, "entries", namespace))).toHaveLength(1);
    expect(await fetchResidue()).toEqual(initialFetchResidue);
  },
  leaseTimeout,
);

function bulkNeed(sample: RunSample): number {
  return (sample.syncNeed ?? []).filter((path) => path.startsWith("bulk/")).length;
}

// Kills: a reused workspace resending more than the changed file, adoption skipped for a
// donor that ran an exec, a retained tree drifting so a later lease resends its directory,
// an adopting acquire launching more than its one revalidate-and-adopt helper, any verb of
// the lease launching Podman more or fewer times than pinned, or reuse regressing warm
// overhead beyond its CI bound.
test("C32: warm leases on a reused workspace send one file and publish the warm p50", async () => {
  const files = 1000;
  const paths = { root, home, configHome, containersConfig };
  const cleanups: (() => Promise<unknown>)[] = [];
  // This test's own root: its workspaces, views, cache and spawn log never meet the suite's.
  const own = await mkdtemp(join(root, "reuse-"));
  // Retained workspaces hold files owned by the sandbox's subordinate identity.
  cleanups.push(() => podmanCommand(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", own]));
  try {
    const reuseRegistry = await openFixtureRegistry();
    cleanups.push(() => reuseRegistry.close());
    const reuseWorktree = await tempDirectory("reuse-worktree");
    cleanups.push(() => rm(reuseWorktree, { force: true, recursive: true }));
    const reuseState = await tempDirectory("reuse-state");
    cleanups.push(() => rm(reuseState, { force: true, recursive: true }));
    for (const path of ["workspaces", "dependencies"]) await mkdir(join(own, path));
    await writeFixtureRepo(reuseWorktree, reuseRegistry, { lockfile: true });
    await writeManyFiles(reuseWorktree, files);
    await writeClientState(reuseState, reuseWorktree, clientId);
    const events: { outcome: string }[] = [];
    const node = await startReuseNode(paths, own, {
      image,
      stateDir: reuseState,
      registryHome: reuseRegistry.home,
      events,
    });
    cleanups.push(() => node.service.close());
    const series = await reuseSeries(
      reuseWorktree,
      { service: node.service, stateDir: reuseState, bearer: node.bearer },
      new Set(),
      { warm: 12, spawnSource: node.spawns },
    );
    expect(series.cold).toMatchObject({ rc: 0, cacheHit: false });
    expect(bulkNeed(series.cold)).toBe(files);
    expect(
      series.warm.map(({ sample }) => ({
        rc: sample.rc,
        cacheHit: sample.cacheHit,
        need: sample.syncNeed,
        bytes: sample.syncApplyBytes,
      })),
    ).toEqual(
      series.warm.map(({ changed }) => ({
        rc: 0,
        cacheHit: true,
        need: [changed],
        bytes: oneFileArchiveBytes,
      })),
    );
    expect(events.map(({ outcome }) => outcome)).toEqual([
      "skipped:no-donor",
      ...series.warm.map(() => "adopted"),
    ]);
    const host = {
      parallelism: availableParallelism(),
      podman: (await podmanCommand(["--version"])).trim(),
    };
    const baseline = await measurePodmanBaseline(podmanCommand, image);
    const report = overheadReport(
      series.warm.map(({ sample }) => sample),
      baseline,
      host,
      1,
    );
    const json = JSON.stringify(
      reuseReport({ files, coldSyncApplyBytes: series.cold.syncApplyBytes, overhead: report }),
    );
    await writeFile(join(tmpdir(), "e2e-reuse.json"), json + "\n");
    console.error("E2E_REUSE_JSON " + json);
    expect(phaseCorpusFailures(report)).toEqual([]);
    // One helper launch checks the donor's marker, walks it, renames it and sweeps its stage
    // key; nothing else on an adopting acquire reaches Podman.
    expect(report.podmanSpawns?.acquire).toEqual({ unshare: 1 });
    // Every launch of the lease is pinned, so one more in any verb fails on any runner; the
    // overhead bound behind it allows for the adopting acquire a fresh workspace does not pay.
    expect(reuseCiFailures(report)).toEqual([]);
  } finally {
    await runCleanups(cleanups);
  }
}, 600_000);

// Kills: a leaf scenario whose terminal execs run ungated or lose their timing line while
// CELL_LEAF_TIMINGS is set, or one that puts a check exec in a leaf.
test("one exec per lease publishes the leaf path beside the whole-unit reap", async () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  const own = await mkdtemp(join(root, "leaf-path-"));
  cleanups.push(() => podmanCommand(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", own]));
  try {
    for (const path of ["workspaces", "dependencies"]) await mkdir(join(own, path));
    // Installed before the backend exists, so no line it writes can go around it.
    const capture = captureLeafTimings();
    cleanups.push(() => {
      capture.restore();
      return Promise.resolve();
    });
    const [linux] = backendsForPlatform("linux", {
      root,
      workspaceRoot: join(own, "workspaces"),
      dependencyRoot: join(own, "dependencies"),
      dependencyCacheRoot: join(own, "dependency-cache"),
      home,
      configHome,
      containersConfig,
      imageAllowlist: [image],
      envAllowlist: [],
    });
    if (linux === undefined) throw new Error("Missing Linux backend");
    // The probe decides whether terminal execs run behind the gate.
    expect(await linux.probe()).toMatchObject({ available: true });
    const timed = readEnv("CELL_LEAF_TIMINGS") !== undefined;
    const rounds: LeafRound[] = [];
    for (let index = 0; index < leafRounds; index++)
      rounds.push(
        await leafRound({ backend: linux, capture, timed }, index, { limits: leafLimits, image }),
      );
    // Report only: the leaf stage numbers have no bound, so nothing below depends on them.
    const report = leafPathReport(rounds, leafDiscarded);
    const json = JSON.stringify(report);
    await writeFile(join(tmpdir(), "e2e-leaf-path.json"), json + "\n");
    console.error("E2E_LEAF_PATH_JSON " + json);
    expect(rounds.flatMap((round) => leafModes.map((mode) => round[mode].rc))).toEqual(
      Array.from({ length: leafRounds * leafModes.length }, () => 0),
    );
    const lines = timed ? leafRounds - leafDiscarded : undefined;
    expect(leafModes.map((mode) => report.modes[mode].leaf?.n)).toEqual([undefined, lines, lines]);
  } finally {
    await runCleanups(cleanups);
  }
}, 300_000);
