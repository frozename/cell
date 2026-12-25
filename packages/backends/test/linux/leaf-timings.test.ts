import { expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type LinuxBackendInternals, runPodmanProcess, SCRATCH_CHECK_NAME } from "#linux-backend";
import { LEAF_TIMINGS_PREFIX, leafTimingsFromEnv } from "#linux-leaf-timings";

import { fakeCalls } from "./fake-calls.js";
import {
  argumentLogged,
  cleanup,
  FAKE_LOG_TEST_TIMEOUT_MS,
  harness,
  limits,
  scratchChecksLogged,
  SLEEP_LONG_ENTERED,
} from "./harness.js";
import { PLACEMENT_WAIT } from "./invocation-fixture.js";

type State = Awaited<ReturnType<typeof harness>>;
type Kind = "check" | "terminal";

const leaseId = "leaf-timed-lease";
const args = {
  leaseId,
  execId: "timed-exec",
  argv: ["tool"] as const,
  cwd: ".",
  env: {},
  stdin: null,
  limits: { ...limits, timeoutS: 30 },
  signal: new AbortController().signal,
};
const on = { CELL_LEAF_TIMINGS: "1" };
/** The fake's exec root starts at tick 123, which is 1,230 ms after boot. */
const uptimeS = (): Promise<number> => Promise.resolve(2);

/** A lease on a backend with these timings; a finished command leaves its leaf empty by default. */
async function open(
  internals: Pick<LinuxBackendInternals, "leafTimings" | "run">,
  kind: Kind,
  emptyOnExit = true,
): Promise<State> {
  const state = await harness({ delaySeconds: 1, internals });
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(state.root, PLACEMENT_WAIT), "");
  if (emptyOnExit) await writeFile(join(state.root, "empty-on-exit"), "");
  await state.backend.createLease({ leaseId, kind, limits, workspaceRoot });
  return state;
}

/** Collects lines and resolves `written` on the first. */
function sink(): {
  readonly lines: string[];
  readonly write: (line: string) => void;
  readonly written: Promise<void>;
} {
  const lines: string[] = [];
  const first = Promise.withResolvers<undefined>();
  return {
    lines,
    write: (line): void => {
      lines.push(line);
      first.resolve(undefined);
    },
    written: first.promise,
  };
}

function parsed(line: string | undefined): unknown {
  expect(line?.startsWith(LEAF_TIMINGS_PREFIX)).toBe(true);
  return JSON.parse((line ?? "").slice(LEAF_TIMINGS_PREFIX.length));
}

// Kills: reading the variable as always on, or timers that are built while the variable is unset.
test("timings exist only when CELL_LEAF_TIMINGS is set to a value", () => {
  expect(leafTimingsFromEnv({})).toBeUndefined();
  expect(leafTimingsFromEnv({ CELL_LEAF_TIMINGS: "" })).toBeUndefined();
  expect(leafTimingsFromEnv(on)).toBeDefined();
});

/**
 * Sourced by the fake Podman before it handles a call. A gated exec's client and the read of its
 * unit's identity run side by side, so the fake holds the read until it has recorded the exec.
 */
function execBeforeIdentity({ root, callLog }: State): string {
  return `case "$*" in *' inspect --type container '*)
  while [ -d '${root}' ] && ! /usr/bin/grep -qx cell-exec '${callLog}'; do /bin/sleep 0.01; done ;;
esac
`;
}

/** Every Podman call of one exec and its lease's release, in order, each per-run name replaced. */
async function launches(
  leafTimings: LinuxBackendInternals["leafTimings"],
  kind: Kind,
): Promise<string[][]> {
  let scratchChecks = 0;
  const run: LinuxBackendInternals["run"] = (request) => {
    if (request.argv.at(-1) === SCRATCH_CHECK_NAME) scratchChecks += 1;
    return runPodmanProcess(request);
  };
  const state = await open({ leafTimings, run }, kind);
  try {
    await writeFile(join(state.root, "podman-hook"), execBeforeIdentity(state));
    expect((await state.backend.spawnIn(args)).code).toBe(0);
    // A check exec ends with a restart of its unit, whose own scratch check runs in the background.
    // A release stops a check still in flight, which the fake may not have recorded by then, so
    // the release waits until every check the backend launched is recorded.
    await scratchChecksLogged(state.callLog, scratchChecks);
    await state.backend.releaseUnit(leaseId);
    const calls = await fakeCalls(state.callLog);
    return calls.map((call) =>
      call.map((word) =>
        word
          .replaceAll(state.root, "ROOT")
          .replaceAll(/[\da-f]{8}-[\da-f-]{27}/g, "UUID")
          .replaceAll(/\b\d{2,}\b/g, "N"),
      ),
    );
  } finally {
    await cleanup(state.root);
  }
}

// Kills: a line written or a Podman call added, dropped or changed while timing is not opted into;
// an opt-in that adds, drops, changes or reorders a Podman call, a background scratch check
// included; or one that puts a check exec behind the gate.
test.each([
  ["terminal", { exec: 1, unshare: 2, scratch: 1 }],
  ["check", { exec: 1, unshare: 0, scratch: 2 }],
] as const)(
  "a %s exec launches the same Podman commands with timings unset and set",
  async (kind, expected) => {
    const stderr = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { lines, write } = sink();
      const off = await launches(undefined, kind);
      const measured = await launches(leafTimingsFromEnv(on, write, { uptimeS }), kind);
      const gated = off.filter((call) => call.includes("cell-exec"));
      expect(gated).toHaveLength(expected.exec);
      expect(off.filter(([name]) => name === "unshare")).toHaveLength(expected.unshare);
      const checks = off.filter((call) => call.at(-1) === SCRATCH_CHECK_NAME);
      expect(checks).toHaveLength(expected.scratch);
      expect(measured).toEqual(off);
      expect(lines).toHaveLength(kind === "terminal" ? 1 : 0);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: a missing stage, a hold measured from anything but the root's start, a kill reported for
// a leaf that was already empty, a second line per invocation, or a line that carries the lease
// id, the exec id, the leaf's name or a path.
test("a finished exec writes one line with its leaf's stages and no identifiers", async () => {
  const { lines, write, written } = sink();
  const state = await open(
    { leafTimings: leafTimingsFromEnv(on, write, { clock: () => 0, uptimeS }) },
    "terminal",
  );
  try {
    await state.backend.spawnIn(args);
    await written;
    await state.backend.stopInvocation(leaseId, args.execId);
    expect(lines).toHaveLength(1);
    expect(parsed(lines[0])).toEqual({
      schema: "cell-leaf-timings/v1",
      unitMs: 0,
      rootMs: 0,
      placeMs: 0,
      heldMs: 770,
      removeMs: 0,
      outcome: "reclaimed",
    });
    for (const secret of [leaseId, args.execId, "invoke-", "/"])
      expect(lines[0]?.replace("cell-leaf-timings/v1", "")).not.toContain(secret);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a stop whose kill and proof, or whose removal, is not measured, or that is reported as
// the removal of a leaf that was already empty.
test(
  "a stopped exec's line carries the kill and the removal",
  async () => {
    const { lines, write, written } = sink();
    const state = await open(
      { leafTimings: leafTimingsFromEnv(on, write, { uptimeS }) },
      "terminal",
      false,
    );
    try {
      const running = await state.backend.spawnInStream({ ...args, argv: ["sleep-long"] });
      await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
      expect(await state.backend.stopInvocation(leaseId, args.execId)).toBe("proven");
      await written;
      await Promise.all([
        new Response(running.stdout).arrayBuffer(),
        new Response(running.stderr).arrayBuffer(),
        running.exited,
      ]);
      expect(lines).toHaveLength(1);
      const line = parsed(lines[0]) as Record<string, unknown>;
      expect(line).toMatchObject({ outcome: "killed" });
      // The fake launches a process for each of these, so a stage that spans nothing reads 0.
      for (const stage of ["placeMs", "killMs", "removeMs"]) expect(line[stage]).toBeGreaterThan(0);
    } finally {
      await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: a stage that spans another, a hold that keeps the time its uptime read took, or a line
// lost, or an exec failed, because the host's uptime cannot be read.
test("each stage spans its own work and an unreadable uptime only omits the hold", async () => {
  let now = 0;
  const advance = (ms: number) => (): Promise<void> => {
    now += ms;
    return Promise.resolve();
  };
  const measure = async (uptime: () => Promise<number>): Promise<unknown> => {
    const { lines, write, written } = sink();
    const timer = leafTimingsFromEnv(on, write, { clock: () => now, uptimeS: uptime })?.begin();
    await timer?.time("unit", advance(1));
    await timer?.time("root", advance(2));
    await timer?.time("place", advance(4));
    timer?.placed({ pid: 7, startTime: "100" });
    await Bun.sleep(0);
    await timer?.time("kill", advance(16));
    await timer?.time("remove", advance(32));
    timer?.emit("killed");
    await written;
    return parsed(lines[0]);
  };
  const stages = { unitMs: 1, rootMs: 2, placeMs: 4, killMs: 16, removeMs: 32 };
  const slowRead = (): Promise<number> => {
    now += 8;
    return Promise.resolve(1.05);
  };
  const line = { schema: "cell-leaf-timings/v1", ...stages, outcome: "killed" };
  expect(await measure(() => Promise.reject(new Error("unreadable")))).toEqual(line);
  expect(await measure(() => Promise.resolve(Number.NaN))).toEqual(line);
  expect(await measure(slowRead)).toEqual({ ...line, heldMs: 42 });
});
