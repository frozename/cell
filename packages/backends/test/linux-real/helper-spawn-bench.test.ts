import { afterAll, beforeAll, expect } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getuid } from "node:process";
import { fileURLToPath } from "node:url";

import type { BenchConfig } from "./helper-spawn-bench-host.js";

import {
  benchmarkDiagnostics,
  benchmarkTimings,
  buildCompiled,
  forwardBenchmarkTimings,
  privateInstallDir,
  run,
  type TimingRecord,
  writeHostEntry,
} from "../linux/compiled-host.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

// The decision data for the helper spawn cost note (docs/helper-spawn-cost.md): a fixed number of
// warm, sequential launches of the cheapest helper actions through the production compiled-host
// path, with Podman called directly. Changing these changes what the report's decision rows rest on.
const warmup = 5;
const repetitions = 30;
const roundActions = ["pending", "measure-tree", "sweep", "clear"] as const;

const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const main = fileURLToPath(new URL("./helper-spawn-bench-host.ts", import.meta.url));

let dir = "";
let installPath = "";
let configPath = "";
let leaseId = "";

function podmanEnv(): Record<string, string> {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("missing Linux service identity");
  const runtime = `/run/user/${String(uid)}`;
  return {
    HOME: join(root, "podman", "home"),
    XDG_CONFIG_HOME: join(root, "podman", "config"),
    CONTAINERS_CONF: join(root, "podman", "containers.conf"),
    PATH: "/usr/bin:/bin",
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
  };
}

beforeAll(async () => {
  if (!ready) return;
  dir = privateInstallDir("cell-helper-spawn-bench-", { requireTmpdir: true });
  installPath = join(dir, "host");
  await buildCompiled(writeHostEntry(dir, main, { wired: true }), installPath);
  await mkdir(workspaceRoot, { recursive: true });
  // The private directory's random name keeps a leftover tree from an earlier run out of the way.
  leaseId = basename(dir);
  const config: BenchConfig = {
    root,
    workspaceRoot,
    dependencyRoot: join(root, "dependencies"),
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    podmanPath: "/usr/bin/podman",
    leaseId,
    warmup,
    repetitions,
  };
  configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify(config));
}, 180_000);

afterAll(async () => {
  if (!ready) return;
  // The tree is an empty directory the host made as this user; nothing inside a user namespace wrote to it.
  if (leaseId !== "") await rm(join(workspaceRoot, leaseId), { recursive: true, force: true });
  if (dir !== "") await rm(dir, { recursive: true, force: true });
});

function launches(records: readonly TimingRecord[]): string[] {
  return records.map(({ kind, action }) => `${String(kind)}:${String(action)}`).sort();
}

function expectedLaunches(count: number): string[] {
  return Array.from({ length: count }, () => roundActions.map((action) => `workspace:${action}`))
    .flat()
    .sort();
}

// Kills: the benchmark timing a launcher other than the compiled entry, recording a launch that did not exit 0, dropping or adding launches, or counting a warm-up launch as measured.
test("a compiled host times warm launches of the cheapest helper actions straight through Podman", async () => {
  const result = await run([installPath, "bench", configPath], {
    cwd: dir,
    env: { ...podmanEnv(), CELL_HELPER_TIMINGS: "1" },
  });
  // The host's raw stderr holds its unlabelled timing lines; a failure message must not carry them.
  const diagnostics = benchmarkDiagnostics(result.stderr);
  expect(result.code, diagnostics).toBe(0);
  const rounds = warmup + repetitions;
  expect(JSON.parse(result.stdout), diagnostics).toEqual({
    rounds,
    unfinished: 0,
    measured: rounds,
  });
  const timings = benchmarkTimings(result.stderr);
  expect(launches(timings.warmup)).toEqual(expectedLaunches(warmup));
  expect(launches(timings.measured)).toEqual(expectedLaunches(repetitions));
  for (const record of [...timings.warmup, ...timings.measured]) {
    expect(record).toMatchObject({ mode: "entry-compiled", exitCode: 0 });
    for (const phase of ["identityCheckMs", "processStartMs", "exitMs"])
      expect(record[phase]).toBeNumber();
  }
  forwardBenchmarkTimings(timings.measured);
}, 300_000);
