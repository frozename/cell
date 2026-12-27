import type { Resources } from "@cell/contract";

import { expect, spyOn, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  ContainerLifecycle,
  LeaseTeardown,
  podmanCreateArgv,
  SCRATCH_CHECK_NAME,
} from "#linux-backend";
import { startUnit, stopUnit } from "#linux-unit-restart";
import { WorkspaceBatchGate } from "#linux-workspace-applier";

import { eagerOnlyMarks } from "./eager-only-marks.js";
import { image, limits } from "./harness.js";

// The values below were captured from the podman-wired lifecycle before the runtime dialect seam
// existed. They pin every argv byte and failure message the lifecycle produces for create, start,
// restart and remove, so moving that behaviour behind a dialect changes none of it.

const encoder = new TextEncoder();
const leaseId = "golden-lease";
const unit = "cell-golden-lease";
const workspace = "/state/workspaces/golden-lease";
const capped: Resources = { ...limits, diskGiB: 0.001, inodes: 4096 };
const GOLDEN_NOW = 1_700_000_000_000;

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

type Answer = (argv: readonly string[]) => Partial<CommandResult>;

interface Recorded {
  readonly argv: readonly string[];
  readonly timeoutMs?: number | undefined;
  readonly outputMaxBytes?: number | undefined;
}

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

function scratchAware(answer: Answer): Answer {
  return (argv) =>
    argv.at(-1) === SCRATCH_CHECK_NAME ? { stdout: encoder.encode(SCRATCH_OUTPUT) } : answer(argv);
}

function lifecycle(answer: Answer = () => ({})): {
  readonly lifecycle: ContainerLifecycle;
  readonly requests: Recorded[];
} {
  const requests: Recorded[] = [];
  const answered = scratchAware(answer);
  return {
    requests,
    lifecycle: new ContainerLifecycle({
      base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
      run: (request): Promise<CommandResult> => {
        const { argv, timeoutMs, outputMaxBytes } = request;
        requests.push({ argv, timeoutMs, outputMaxBytes });
        request.trackExit?.(Promise.resolve(0), 1);
        return Promise.resolve(result(answered(argv)));
      },
      dependencyRoot: "/state/dependencies",
      cgroupParentSlice: "cell.slice",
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

const HARDENING = [
  "--network=none",
  "--pull=never",
  "--image-volume=ignore",
  "--log-driver=none",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--read-only",
  "--read-only-tmpfs=false",
  "--entrypoint",
  '["sleep","infinity"]',
  "--init",
] as const;

const LIMIT_ARGS = [
  "--env",
  "HOME=/home/sandbox",
  "--pids-limit",
  "64",
  "--memory",
  "4g",
  "--cpus",
  "2",
  "--userns=auto",
  "--user=1000:1000",
] as const;

const SCRATCH_MOUNTS = [
  "--mount",
  "type=volume,source=cell-golden-lease-tmp,destination=/tmp,rw,noexec,nosuid,nodev,U=true",
  "--mount",
  "type=volume,source=cell-golden-lease-home,destination=/home/sandbox,rw,noexec,nosuid,nodev,U=true",
] as const;

const GOLDEN_CREATE = [
  "create",
  "--name",
  unit,
  ...HARDENING,
  ...SCRATCH_MOUNTS,
  ...LIMIT_ARGS,
  "--cgroup-parent",
  "cell.slice",
  "--volume",
  "/state/workspaces/golden-lease:/workspace:U,nosuid,nodev",
  "--volume",
  "/state/dependencies:/workspace/node_modules:ro,nosuid,nodev",
  "--workdir",
  "/workspace",
  "--",
  image,
];

// Kills: any reordering, rewording or dropped flag in the lease unit's create argv, for a unit
// with and without bounded scratch, dependencies, dependency views and a cgroup parent.
test("the lease unit create argv is byte-identical to the podman-wired lifecycle", () => {
  expect(JSON.stringify(podmanCreateArgv({ container: unit, image, workspace, limits }))).toBe(
    JSON.stringify([
      "create",
      "--name",
      unit,
      ...HARDENING,
      ...SCRATCH_MOUNTS,
      ...LIMIT_ARGS,
      "--volume",
      "/state/workspaces/golden-lease:/workspace:U,nosuid,nodev",
      "--workdir",
      "/workspace",
      "--",
      image,
    ]),
  );
  expect(
    JSON.stringify(
      podmanCreateArgv({
        container: unit,
        image,
        workspace,
        limits: capped,
        dependencies: "/state/dependencies",
        cgroupParent: "cell.slice",
      }),
    ),
  ).toBe(JSON.stringify(GOLDEN_CREATE));
  expect(
    JSON.stringify(
      podmanCreateArgv({
        container: unit,
        image,
        workspace,
        limits,
        dependencies: "/state/dependencies",
        dependencyViews: {
          root: "/state/views/root",
          members: [{ path: "packages/a", source: "/state/views/a" }],
        },
      }),
    ),
  ).toBe(
    JSON.stringify([
      "create",
      "--name",
      unit,
      ...HARDENING,
      ...SCRATCH_MOUNTS,
      ...LIMIT_ARGS,
      "--volume",
      "/state/workspaces/golden-lease:/workspace:U,nosuid,nodev",
      "--volume",
      "/state/views/root:/workspace/node_modules:ro,nosuid,nodev",
      "--volume",
      "/state/views/a:/workspace/packages/a/node_modules:ro,nosuid,nodev",
      "--workdir",
      "/workspace",
      "--",
      image,
    ]),
  );
});

// Kills: a changed argv, deadline or output bound, or an added or dropped podman launch, for any
// of create, start, restart and remove as the lifecycle runs them.
test("create, start, restart and remove run the podman-wired commands", async () => {
  const { lifecycle: unitLifecycle, requests } = lifecycle();
  const scratch: Recorded = {
    argv: [
      "exec",
      unit,
      "/bin/sh",
      "-c",
      "/bin/cat /proc/self/mountinfo && echo cell-scratch-section && df -B1 /tmp /home/sandbox" +
        " && echo cell-scratch-section && df -i /tmp /home/sandbox && echo cell-scratch-section" +
        " && stat -c '%n %a %u %g' /tmp /home/sandbox",
      SCRATCH_CHECK_NAME,
    ],
    timeoutMs: 10_000,
    outputMaxBytes: 1_048_576,
  };
  const volumeCreate = (name: string, mode: string): Recorded => ({
    argv: [
      "volume",
      "create",
      "--driver",
      "local",
      "--opt",
      "type=tmpfs",
      "--opt",
      "device=tmpfs",
      "--opt",
      `o=uid=0,gid=0,mode=${mode},noexec,nosuid,nodev,size=589824,nr_inodes=2048`,
      name,
    ],
    timeoutMs: 10_000,
    outputMaxBytes: 4096,
  });
  // The scratch check's deadline is what is left of its budget when the exec launches, read from
  // the wall clock twice. Holding the clock still keeps a millisecond from passing between the two.
  const clock = spyOn(Date, "now").mockReturnValue(GOLDEN_NOW);
  try {
    await unitLifecycle.create({ leaseId, kind: "terminal", limits: capped, image }, workspace);
    await unitLifecycle.start(leaseId);
    await unitLifecycle.assertScratchProven(leaseId);
    await unitLifecycle.reap(leaseId);
    await unitLifecycle.assertScratchProven(leaseId);
    await unitLifecycle.release(leaseId);
  } finally {
    clock.mockRestore();
  }
  expect(requests).toEqual([
    volumeCreate("cell-golden-lease-tmp", "1777"),
    volumeCreate("cell-golden-lease-home", "0700"),
    { argv: GOLDEN_CREATE, timeoutMs: undefined, outputMaxBytes: undefined },
    { argv: ["start", unit], timeoutMs: undefined, outputMaxBytes: undefined },
    scratch,
    { argv: ["stop", "--time", "0", unit], timeoutMs: 2_000, outputMaxBytes: 4096 },
    { argv: ["start", unit], timeoutMs: 5_000, outputMaxBytes: 4096 },
    scratch,
    {
      argv: ["rm", "--force", "--volumes", "--time", "0", unit],
      timeoutMs: 10_000,
      outputMaxBytes: 4096,
    },
    {
      argv: ["volume", "remove", "cell-golden-lease-tmp", "cell-golden-lease-home"],
      timeoutMs: 10_000,
      outputMaxBytes: 4096,
    },
  ]);
});

const failed = (stderr: string, code = 125): Partial<CommandResult> => ({
  code,
  stderr: encoder.encode(stderr),
});

// Kills: a reworded or remapped failure for a podman create, including a name conflict that is
// no longer recognised as one, for the unit and for its tmpfs volumes.
test.each([
  [
    "unit name conflict",
    (argv: readonly string[]): Partial<CommandResult> =>
      argv[0] === "create"
        ? failed('the container name "cell-golden-lease" is already in use')
        : {},
    'isolation unit name conflict: the container name "cell-golden-lease" is already in use',
  ],
  [
    "unit failure",
    (argv: readonly string[]): Partial<CommandResult> =>
      argv[0] === "create" ? failed("boom") : {},
    "Podman create isolation unit failed with exit code 125: boom",
  ],
  [
    "unit timeout",
    (argv: readonly string[]): Partial<CommandResult> =>
      argv[0] === "create" ? { code: 124, timedOut: true } : {},
    "Podman create isolation unit timed out",
  ],
  [
    "volume name conflict",
    (argv: readonly string[]): Partial<CommandResult> =>
      argv[1] === "create" ? failed("volume is being used") : {},
    "isolation unit name conflict: volume is being used",
  ],
  [
    "volume failure",
    (argv: readonly string[]): Partial<CommandResult> =>
      argv[1] === "create" ? failed("no space") : {},
    "Podman create isolation unit tmpfs volumes failed with exit code 125: no space",
  ],
  [
    "unit failure with volumes left",
    (argv: readonly string[]): Partial<CommandResult> => {
      if (argv[0] === "create") return failed("boom");
      return argv[1] === "remove" ? failed("busy", 2) : {};
    },
    "Podman create isolation unit failed with exit code 125: boom; " +
      "Podman unit tmpfs volume removal failed with exit code 2: busy",
  ],
] as const)("a podman create %s maps to its failure", async (_case, answer, expected) => {
  const { lifecycle: unitLifecycle } = lifecycle(answer);
  const created = unitLifecycle.create(
    { leaseId, kind: "terminal", limits: capped, image },
    workspace,
  );
  expect(await message(created)).toBe(expected);
});

// Kills: a reworded failure for the lease unit's first start.
test("a failed first start maps to its failure", async () => {
  const { lifecycle: unitLifecycle } = lifecycle((argv) =>
    argv[0] === "start" ? failed("no such image") : {},
  );
  await unitLifecycle.create({ leaseId, kind: "terminal", limits: capped, image }, workspace);
  expect(await message(unitLifecycle.start(leaseId))).toBe(
    "Podman start isolation unit failed with exit code 125: no such image",
  );
});

const management = (
  answer: Partial<CommandResult>,
): {
  readonly base: (argv: readonly string[], extras: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
} => ({
  base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
  run: (): Promise<CommandResult> => Promise.resolve(result(answer)),
});

// Kills: a reworded restart failure, or a restart step that accepts a timeout.
test.each([
  [
    stopUnit,
    { ...failed("stuck"), timedOut: true },
    "Podman stop for lease reaping timed out: stuck",
  ],
  [stopUnit, failed("stuck"), "Podman stop for lease reaping failed with exit code 125: stuck"],
  [startUnit, { code: 0, timedOut: true }, "Podman start for lease reaping timed out"],
  [startUnit, failed("gone"), "Podman start for lease reaping failed with exit code 125: gone"],
] as const)("restart step %# maps to its failure", async (step, answer, expected) => {
  expect(await message(step(management(answer), unit))).toBe(expected);
});

// Kills: accepting a removal's stderr as proof that the unit is absent, accepting an inconclusive
// absence check, checking when the removal itself settled the question, accepting a timed-out or
// truncated removal, or rewording a removal failure.
test.each([
  ["a removed unit", {}, undefined, "removed"],
  ["a missing unit", failed("Error: no such container cell-golden-lease"), { code: 1 }, "removed"],
  ["a unit not found", failed("container cell-golden-lease not found"), { code: 1 }, "removed"],
  [
    "a unit still present after a missing-unit message",
    failed("container monitor not found during removal"),
    { code: 0 },
    "Podman unit removal failed with exit code 125: container monitor not found during removal",
  ],
  [
    "a failed absence check",
    failed("no such container"),
    { code: 125 },
    "Podman unit removal failed with exit code 125: no such container",
  ],
  [
    "a timed-out absence check",
    failed("no such container"),
    { code: 1, timedOut: true },
    "Podman unit removal failed with exit code 125: no such container",
  ],
  [
    "a truncated absence check",
    failed("no such container"),
    { code: 1, outputLimitReached: true },
    "Podman unit removal failed with exit code 125: no such container",
  ],
  [
    "an absence check whose output was cut off",
    failed("no such container"),
    { code: 1, streamsClosedByBound: true },
    "Podman unit removal failed with exit code 125: no such container",
  ],
  [
    "an absence check that printed an error",
    failed("no such container"),
    failed("storage unavailable", 1),
    "Podman unit removal failed with exit code 125: no such container",
  ],
  [
    "a refused removal",
    failed("busy"),
    undefined,
    "Podman unit removal failed with exit code 125: busy",
  ],
  [
    "a timed-out removal",
    { ...failed("no such container"), timedOut: true },
    undefined,
    "Podman unit removal timed out: no such container",
  ],
  [
    "a truncated removal",
    { ...failed("no such container"), outputLimitReached: true },
    undefined,
    "Podman unit removal failed with exit code 125: no such container",
  ],
] as const)("podman rm with %s maps to its outcome", async (_case, answer, exists, expected) => {
  const { lifecycle: unitLifecycle, requests } = lifecycle((argv) => {
    if (argv[0] === "rm") return answer;
    return argv[0] === "container" ? (exists ?? { code: 1 }) : {};
  });
  const removed = await unitLifecycle.remove(unit);
  expect(removed.removed ? "removed" : removed.error.message).toBe(expected);
  expect(requests.filter(({ argv }) => argv[0] === "container")).toEqual(
    exists === undefined
      ? []
      : [{ argv: ["container", "exists", unit], timeoutMs: 10_000, outputMaxBytes: 4096 }],
  );
});

// Kills: treating an absence check that never ran as proof that the unit is absent.
test("an absence check that cannot run leaves the unit's removal unproven", async () => {
  const { lifecycle: unitLifecycle } = lifecycle((argv) => {
    if (argv[0] === "container") throw new Error("spawn refused");
    return argv[0] === "rm" ? failed("no such container") : {};
  });
  const removed = await unitLifecycle.remove(unit);
  expect(removed.removed ? "removed" : removed.error.message).toBe(
    "Podman unit removal failed with exit code 125: no such container",
  );
});

// Kills: a reworded failure for the tmpfs volumes left after a proven unit removal.
test("a removal that leaves the unit's volumes maps to its failure", async () => {
  const { lifecycle: unitLifecycle } = lifecycle((argv) =>
    argv[0] === "volume" && argv[1] === "remove" ? failed("in use", 1) : {},
  );
  const removed = await unitLifecycle.remove(unit);
  expect(removed.removed ? "removed" : removed.error.message).toBe(
    "Podman unit tmpfs volume removal failed with exit code 1: in use",
  );
});
