import { backendsForPlatform, type LinuxBackendOptions } from "@cell/backends";
import { execPath } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { benchmarkMeasuredMarker } from "../linux/compiled-host.js";

export interface BenchConfig extends Pick<
  LinuxBackendOptions,
  "workspaceRoot" | "dependencyRoot" | "home" | "configHome" | "containersConfig" | "podmanPath"
> {
  readonly root: string;
  readonly leaseId: string;
  readonly warmup: number;
  readonly repetitions: number;
}

interface RoundOutcome {
  readonly unfinished: boolean;
  readonly measured: boolean;
}

// Each warm-up backend call returns only after its helper's stdout ended or was cancelled, so its
// timing line is already written when the marker goes out; this pause is a margin, not what orders them.
const settleMs = 250;

/**
 * One round of the cheapest actions, one launch at a time: `pending` (no marker to find),
 * `measure-tree` (an empty tree), then `sweep` and `clear` (an empty stage, no marker).
 */
async function round(backend: LinuxContainerBackend, leaseId: string): Promise<RoundOutcome> {
  const unfinished = await backend.hasUnfinishedWorkspacePublish(leaseId);
  const usage = await backend.measureWorkspaceTree(leaseId);
  await backend.sweepWorkspaceStage(leaseId);
  return { unfinished, measured: usage !== undefined };
}

async function rounds(
  backend: LinuxContainerBackend,
  leaseId: string,
  count: number,
): Promise<RoundOutcome[]> {
  const outcomes: RoundOutcome[] = [];
  for (let index = 0; index < count; index++) outcomes.push(await round(backend, leaseId));
  return outcomes;
}

async function bench(config: BenchConfig): Promise<object> {
  // The production compiled-host path: helperEntry names this image, and Podman is called directly.
  const [backend] = backendsForPlatform("linux", {
    root: config.root,
    workspaceRoot: config.workspaceRoot,
    dependencyRoot: config.dependencyRoot,
    home: config.home,
    configHome: config.configHome,
    containersConfig: config.containersConfig,
    podmanPath: config.podmanPath,
    imageAllowlist: [],
    envAllowlist: [],
    helperEntry: { executable: execPath },
  });
  if (!(backend instanceof LinuxContainerBackend)) throw new Error("missing Linux backend");
  await backend.createWorkspace(config.leaseId);
  const warm = await rounds(backend, config.leaseId, config.warmup);
  await Bun.sleep(settleMs);
  console.error(benchmarkMeasuredMarker);
  const outcomes = [...warm, ...(await rounds(backend, config.leaseId, config.repetitions))];
  return {
    rounds: outcomes.length,
    unfinished: outcomes.filter(({ unfinished }) => unfinished).length,
    measured: outcomes.filter(({ measured }) => measured).length,
  };
}

const [, , mode, path] = Bun.argv;
if (mode !== "bench" || path === undefined) throw new Error("expected bench and config");
// The test owns this private file and writes the matching BenchConfig immediately before launching.
const config = (await Bun.file(path).json()) as BenchConfig;
await Bun.write(Bun.stdout, JSON.stringify(await bench(config)) + "\n");
