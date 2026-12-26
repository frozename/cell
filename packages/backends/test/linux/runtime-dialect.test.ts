import { expect, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  ContainerLifecycle,
  LeaseTeardown,
  SCRATCH_CHECK_NAME,
} from "#linux-backend";
import { WorkspaceBatchGate } from "#linux-workspace-applier";

import { eagerOnlyMarks } from "./eager-only-marks.js";
import { image, limits } from "./harness.js";

type Dialect = NonNullable<ConstructorParameters<typeof ContainerLifecycle>[0]["dialect"]>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const leaseId = "dialect-lease";
const unit = "cell-dialect-lease";
const workspace = "/state/workspaces/dialect-lease";

const SCRATCH_OUTPUT = [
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

/** A dialect whose every command and failure is recognisably its own, unlike Podman's. */
const alternate: Dialect = {
  prepare: () => Promise.resolve(),
  createArgv: (spec) => ["alt-create", spec.container, spec.image],
  startArgv: (container) => ["alt-start", container],
  restartArgv: (container) => ({
    stop: ["alt-stop", container],
    start: ["alt-resume", container],
  }),
  removeArgv: (container) => ["alt-rm", container],
  nameConflict: (_step, result) => decoder.decode(result.stderr).includes("taken"),
  removed: (result) => result.code === 0,
  missing: (result) => decoder.decode(result.stderr).includes("gone"),
  existsArgv: (container) => ["alt-exists", container],
  absent: (result) => result.code === 9,
  failure: (step, result) => new Error(`alt ${step} ${String(result?.code)}`),
  unitProblem: () => undefined,
  probing: () => () => undefined,
};

function result(patch: Partial<CommandResult>): CommandResult {
  return {
    code: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...patch,
  };
}

function lifecycle(answer: (argv: readonly string[]) => Partial<CommandResult> = () => ({})): {
  readonly lifecycle: ContainerLifecycle;
  readonly verbs: string[];
} {
  const verbs: string[] = [];
  return {
    verbs,
    lifecycle: new ContainerLifecycle({
      base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
      run: (request): Promise<CommandResult> => {
        const { argv } = request;
        const scratch = argv.at(-1) === SCRATCH_CHECK_NAME;
        verbs.push(scratch ? "scratch" : argv.slice(0, argv[0] === "volume" ? 2 : 1).join(" "));
        return Promise.resolve(
          result(scratch ? { stdout: encoder.encode(SCRATCH_OUTPUT) } : answer(argv)),
        );
      },
      dialect: alternate,
      dependencyRoot: "/state/dependencies",
      cgroupParentSlice: undefined,
      kinds: new Map(),
      invocations: new Map(),
      suspended: new Set(),
      managedViews: new Map(),
      retiredLeases: new Set(),
      teardown: new LeaseTeardown(),
      workspaceGate: new WorkspaceBatchGate(),
      cancelWorkspaceBatch: (): Promise<void> => Promise.resolve(),
      uncreatedLeases: eagerOnlyMarks,
    }),
  };
}

async function message(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

const failed = (stderr: string): Partial<CommandResult> => ({
  code: 7,
  stderr: encoder.encode(stderr),
});

/** An engine's refusal of a unit create, the only end of one whose message is its answer. */
const refused = (stderr: string): Partial<CommandResult> => ({ ...failed(stderr), code: 125 });

async function created(answer?: (argv: readonly string[]) => Partial<CommandResult>): Promise<{
  readonly lifecycle: ContainerLifecycle;
  readonly verbs: string[];
}> {
  const made = lifecycle(answer);
  await made.lifecycle.create({ leaseId, kind: "terminal", limits, image }, workspace);
  return made;
}

// Kills: a lifecycle verb that still builds Podman's argv itself instead of asking its dialect.
test("create, start, restart and remove run the dialect's commands", async () => {
  const { lifecycle: unitLifecycle, verbs } = await created();
  await unitLifecycle.start(leaseId);
  await unitLifecycle.assertScratchProven(leaseId);
  await unitLifecycle.reap(leaseId);
  await unitLifecycle.assertScratchProven(leaseId);
  await unitLifecycle.release(leaseId);
  expect(verbs).toEqual([
    "volume create",
    "volume create",
    "alt-create",
    "alt-start",
    "scratch",
    "alt-stop",
    "alt-resume",
    "scratch",
    "alt-rm",
    "volume remove",
  ]);
});

// Kills: a create failure, or a name conflict, that the lifecycle maps with Podman's wording or
// Podman's stderr patterns instead of the dialect's.
test.each([
  ["a refused create", refused("refused"), "alt create 125"],
  ["a name another unit holds", refused("name taken"), "isolation unit name conflict: name taken"],
] as const)("%s maps through the dialect", async (_case, answer, expected) => {
  const unitLifecycle = lifecycle((argv) => (argv[0] === "alt-create" ? answer : {})).lifecycle;
  const creation = unitLifecycle.create({ leaseId, kind: "terminal", limits, image }, workspace);
  expect(await message(creation)).toBe(expected);
});

// Kills: a tmpfs volume failure or conflict that bypasses the dialect's mapping.
test.each([
  ["a refused volume", failed("refused"), "alt create-volumes 7"],
  ["a volume another unit holds", failed("taken"), "isolation unit name conflict: taken"],
] as const)("%s maps through the dialect", async (_case, answer, expected) => {
  const unitLifecycle = lifecycle((argv) => (argv[1] === "create" ? answer : {})).lifecycle;
  const creation = unitLifecycle.create({ leaseId, kind: "terminal", limits, image }, workspace);
  expect(await message(creation)).toBe(expected);
});

// Kills: a first-start failure the lifecycle words itself instead of asking its dialect.
test("a failed start maps through the dialect", async () => {
  const { lifecycle: unitLifecycle } = await created((argv) =>
    argv[0] === "alt-start" ? failed("refused") : {},
  );
  expect(await message(unitLifecycle.start(leaseId))).toBe("alt start 7");
});

// Kills: a restart step failure the lifecycle words itself instead of asking its dialect.
test.each([
  ["alt-stop", "alt restart-stop 7"],
  ["alt-resume", "alt restart-start 7"],
] as const)("a failed %s during a reap maps through the dialect", async (verb, expected) => {
  let failing = false;
  const { lifecycle: unitLifecycle } = await created((argv) =>
    failing && argv[0] === verb ? failed("refused") : {},
  );
  await unitLifecycle.start(leaseId);
  await unitLifecycle.assertScratchProven(leaseId);
  failing = true;
  expect(await message(unitLifecycle.reap(leaseId))).toBe(expected);
});

// Kills: judging a removal or its absence check by Podman's patterns or argv instead of the
// dialect's, or wording its failure as Podman's.
test.each([
  ["a unit already gone", failed("gone"), 9, "removed"],
  ["a unit still there", failed("gone"), 1, "alt remove 7"],
  ["a refused removal", failed("no such container"), 9, "alt remove 7"],
] as const)("a removal of %s maps through the dialect", async (_case, answer, exists, expected) => {
  const unitLifecycle = lifecycle((argv) => {
    if (argv[0] === "alt-rm") return answer;
    return argv[0] === "alt-exists" ? { code: exists } : {};
  }).lifecycle;
  const removed = await unitLifecycle.remove(unit);
  expect(removed.removed ? "removed" : removed.error.message).toBe(expected);
});
