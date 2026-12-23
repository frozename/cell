import type { Resources } from "@cell/contract";

import { expect, spyOn, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  ContainerLifecycle,
  LeaseTeardown,
  SCRATCH_CHECK_NAME,
} from "#linux-backend";
import { REAP_TIMINGS_PREFIX, type ReapTimings, reapTimingsFromEnv } from "#linux-reap-timings";
import { WorkspaceBatchGate } from "#linux-workspace-applier";

import { eagerOnlyMarks } from "./eager-only-marks.js";
import { image, limits } from "./harness.js";

const encoder = new TextEncoder();
const capped: Resources = { ...limits, diskGiB: 0.001, inodes: 4096 };
const leaseId = "timed-lease";

function scratchOutput(): string {
  return [
    "1 0 0:1 / / ro,nosuid,nodev - overlay overlay rw",
    "2 1 0:2 / /tmp rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw",
    "3 1 0:3 / /home/sandbox rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw",
    "cell-scratch-section",
    "Filesystem 1B-blocks Used Available Use% Mounted on",
    "tmpfs 589824 0 589824 0% /tmp",
    "tmpfs 589824 0 589824 0% /home/sandbox",
    "cell-scratch-section",
    "Filesystem Inodes IUsed IFree IUse% Mounted on",
    "tmpfs 2048 1 2047 1% /tmp",
    "tmpfs 2048 1 2047 1% /home/sandbox",
    "cell-scratch-section",
    "/tmp 1777 1000 1000",
    "/home/sandbox 700 1000 1000",
    "",
  ].join("\n");
}

function result(patch: Partial<CommandResult>): CommandResult {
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

async function reapSubcommands(reapTimings: ReapTimings | undefined): Promise<string[]> {
  const calls: string[] = [];
  const lifecycle = new ContainerLifecycle({
    base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
    run: (request): Promise<CommandResult> => {
      calls.push(request.argv[0] ?? "");
      const scratch = request.argv.at(-1) === SCRATCH_CHECK_NAME;
      return Promise.resolve(result(scratch ? { stdout: encoder.encode(scratchOutput()) } : {}));
    },
    dependencyRoot: "/state/dependencies",
    uncreatedLeases: eagerOnlyMarks,
    cgroupParentSlice: undefined,
    kinds: new Map(),
    invocations: new Map(),
    suspended: new Set(),
    managedViews: new Map(),
    retiredLeases: new Set(),
    teardown: new LeaseTeardown(),
    workspaceGate: new WorkspaceBatchGate(),
    cancelWorkspaceBatch: (): Promise<void> => Promise.resolve(),
    reapTimings,
  });
  await lifecycle.create({ leaseId, kind: "check", limits: capped, image }, "/state/workspaces/x");
  await lifecycle.start(leaseId);
  await lifecycle.assertScratchProven(leaseId);
  calls.length = 0;
  await lifecycle.reap(leaseId);
  await lifecycle.assertScratchProven(leaseId);
  return calls;
}

// Kills: reading the variable as always on, or a timer that is built while the variable is unset.
test("timings exist only when CELL_REAP_TIMINGS is set to a value", () => {
  expect(reapTimingsFromEnv({})).toBeUndefined();
  expect(reapTimingsFromEnv({ CELL_REAP_TIMINGS: "" })).toBeUndefined();
  expect(reapTimingsFromEnv({ CELL_REAP_TIMINGS: "1" })).toBeDefined();
});

// Kills: writing a line or changing the podman calls of a reap while timing is not opted into.
test("a reap with timings unset writes nothing and runs the same podman calls", async () => {
  const written = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const off = await reapSubcommands(reapTimingsFromEnv({}));
    const lines: string[] = [];
    const on = await reapSubcommands(
      reapTimingsFromEnv({ CELL_REAP_TIMINGS: "1" }, (l) => lines.push(l)),
    );
    expect(off).toEqual(["stop", "start", "exec"]);
    expect(on).toEqual(off);
    expect(written).not.toHaveBeenCalled();
  } finally {
    written.mockRestore();
  }
});

// Kills: a missing stage, a stage that spans another, a second line per reap, or a line that
// carries the lease id or a path.
test("an opted-in reap writes one line with the stage durations and no identifiers", async () => {
  const lines: string[] = [];
  let now = 0;
  const step = [10, 20, 30];
  let index = 0;
  const clock = (): number => {
    now += step[index % step.length] ?? 0;
    index += 1;
    return now;
  };
  const timings = reapTimingsFromEnv({ CELL_REAP_TIMINGS: "1" }, (line) => lines.push(line), clock);
  await reapSubcommands(timings);
  const [only, ...rest] = lines;
  expect(rest).toEqual([]);
  expect(only?.startsWith(REAP_TIMINGS_PREFIX)).toBe(true);
  const parsed: unknown = JSON.parse((only ?? "").slice(REAP_TIMINGS_PREFIX.length));
  expect(parsed).toEqual({
    schema: "cell-reap-timings/v1",
    stopMs: 30,
    startMs: 20,
    scratchMs: 10,
  });
  expect(only).not.toContain(leaseId);
});
