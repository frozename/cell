import type { Resources } from "@cell/contract";

import { expect, spyOn, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  ContainerLifecycle,
  LeaseTeardown,
  SCRATCH_CHECK_NAME,
  scratchCheckArgv,
  scratchCheckReason,
  type SpawnInArgs,
} from "#linux-backend";
import { WorkspaceBatchGate } from "#linux-workspace-applier";

import { eagerOnlyMarks } from "./eager-only-marks.js";
import {
  cleanup,
  FAKE_LOG_TEST_TIMEOUT_MS,
  harness,
  image,
  limits,
  rejectionReason,
  scratchChecks,
  scratchChecksLogged,
} from "./harness.js";

const encoder = new TextEncoder();
const capped: Resources = { ...limits, diskGiB: 0.001, inodes: 4096 };
const leaseId = "scratch-lease";
const unit = "cell-scratch-lease";

/** The check output a correctly mounted 0.001 GiB, 4096-inode unit prints. */
function output(patch: { tmpType?: string; tmpFlags?: string; tmpInodes?: number } = {}): string {
  return [
    "1 0 0:1 / / ro,nosuid,nodev - overlay overlay rw",
    `2 1 0:2 / /tmp ${patch.tmpFlags ?? "rw,nosuid,nodev,noexec,relatime"} - ${patch.tmpType ?? "tmpfs"} tmpfs rw`,
    "3 1 0:3 / /home/sandbox rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw",
    "cell-scratch-section",
    "Filesystem 1B-blocks Used Available Use% Mounted on",
    "tmpfs 589824 0 589824 0% /tmp",
    "tmpfs 589824 0 589824 0% /home/sandbox",
    "cell-scratch-section",
    "Filesystem Inodes IUsed IFree IUse% Mounted on",
    `tmpfs ${String(patch.tmpInodes ?? 2048)} 1 2047 1% /tmp`,
    "tmpfs 2048 1 2047 1% /home/sandbox",
    "cell-scratch-section",
    "/tmp 1777 1000 1000",
    "/home/sandbox 700 1000 1000",
    "",
  ].join("\n");
}

function execArgs(execId: string): SpawnInArgs {
  return {
    leaseId,
    execId,
    argv: ["tool"],
    cwd: ".",
    env: {},
    stdin: null,
    limits: capped,
    signal: new AbortController().signal,
  };
}

// Kills: a scratch check that accepts a host directory, a mount without noexec, or a cap other
// than the lease's, or that reads a partial run as proof.
test.each([
  ["the bounded tmpfs mounts", output(), undefined],
  ["a volume's host directory", output({ tmpType: "ext4" }), "probe tmpfs mount for /tmp"],
  ["a mount without noexec", output({ tmpFlags: "rw,nosuid,nodev" }), "probe tmpfs mount for /tmp"],
  ["an uncapped inode total", output({ tmpInodes: 253_952 }), "probe tmpfs inodes for /tmp"],
  ["a partial run", output().split("cell-scratch-section")[0] ?? "", "incomplete"],
] as const)("the scratch check reads %s", (_case, text, reason) => {
  const observed = scratchCheckReason(text, capped);
  if (reason === undefined) expect(observed).toBeUndefined();
  else expect(observed).toContain(reason);
});

// Kills: a check that demands caps the lease never set.
test("the scratch check skips the size and inode caps a lease leaves unset", () => {
  expect(scratchCheckReason(output({ tmpInodes: 253_952 }), limits)).toBeUndefined();
  expect(scratchCheckReason(output({ tmpType: "ext4" }), limits)).toContain("probe tmpfs mount");
});

// Kills: a scratch check that costs more than one exec per start.
test("the scratch check is one exec of one shell run", () => {
  const argv = scratchCheckArgv(unit);
  expect(argv.slice(0, 4)).toEqual(["exec", unit, "/bin/sh", "-c"]);
  expect(argv.at(-1)).toBe(SCRATCH_CHECK_NAME);
  expect(argv[4]).not.toContain("\n");
});

interface FakeLifecycle {
  readonly lifecycle: ContainerLifecycle;
  readonly calls: CommandRequest[];
  readonly retired: Set<string>;
}

function result(patch: Partial<CommandResult> = {}): CommandResult {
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

function fakeLifecycle(
  answer: (argv: readonly string[]) => Partial<CommandResult> = (): Partial<CommandResult> => ({}),
  hold: (argv: readonly string[]) => Promise<void> = (): Promise<void> => Promise.resolve(),
): FakeLifecycle {
  const calls: CommandRequest[] = [];
  const retired = new Set<string>();
  const lifecycle = new ContainerLifecycle({
    base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
    run: async (request): Promise<CommandResult> => {
      calls.push(request);
      await hold(request.argv);
      return result(answer(request.argv));
    },
    dependencyRoot: "/state/dependencies",
    uncreatedLeases: eagerOnlyMarks,
    cgroupParentSlice: undefined,
    kinds: new Map(),
    invocations: new Map(),
    suspended: new Set(),
    managedViews: new Map(),
    retiredLeases: retired,
    teardown: new LeaseTeardown(),
    workspaceGate: new WorkspaceBatchGate(),
    cancelWorkspaceBatch: (): Promise<void> => Promise.resolve(),
  });
  return { lifecycle, calls, retired };
}

function scratchAnswer(text: () => string): (argv: readonly string[]) => Partial<CommandResult> {
  return (argv) => (argv.at(-1) === SCRATCH_CHECK_NAME ? { stdout: encoder.encode(text()) } : {});
}

async function created(fake: FakeLifecycle): Promise<void> {
  await fake.lifecycle.create(
    { leaseId, kind: "check", limits: capped, image },
    "/state/workspaces/scratch-lease",
  );
}

// Kills: a reap whose start has only what stop left of a shared deadline, or a reap that serves
// the unit without proving its scratch mounts.
test("a reap gives start its own deadline and proves the scratch mounts after it", async () => {
  const fake = fakeLifecycle(scratchAnswer(output));
  await created(fake);
  await fake.lifecycle.start(leaseId);
  await fake.lifecycle.assertScratchProven(leaseId);
  const before = fake.calls.length;
  await fake.lifecycle.reap(leaseId);
  await fake.lifecycle.assertScratchProven(leaseId);
  const reap = fake.calls.slice(before);
  expect(reap.map(({ argv }) => argv[0])).toEqual(["stop", "start", "exec"]);
  expect(reap[0]?.timeoutMs).toBe(2_000);
  expect(reap[1]?.timeoutMs).toBe(5_000);
  expect(reap[2]?.argv).toEqual(scratchCheckArgv(unit));
  expect(fake.retired.size).toBe(0);
});

// Kills: serving a reaped unit whose volumes came back as their host directories, uncapped.
test("a reap that cannot prove the scratch mounts retires the lease", async () => {
  let text = output();
  const fake = fakeLifecycle(scratchAnswer(() => text));
  await created(fake);
  await fake.lifecycle.start(leaseId);
  await fake.lifecycle.assertScratchProven(leaseId);
  text = output({ tmpType: "ext4" });
  await fake.lifecycle.reap(leaseId);
  expect(await rejectionReason(fake.lifecycle.assertScratchProven(leaseId))).toContain(
    "slot must be retired: sandbox scratch mounts could not be proven: probe tmpfs mount for /tmp",
  );
  expect(fake.retired).toEqual(new Set([leaseId]));
});

// Kills: treating a failed or truncated check exec as proof.
test.each([
  ["a failed exec", { code: 1 }],
  ["a timed-out exec", { timedOut: true }],
  ["truncated output", { outputLimitReached: true }],
] as const)("a start with %s retires the lease", async (_case, patch) => {
  const fake = fakeLifecycle((argv) =>
    argv.at(-1) === SCRATCH_CHECK_NAME ? { stdout: encoder.encode(output()), ...patch } : {},
  );
  await created(fake);
  await fake.lifecycle.start(leaseId);
  expect(await rejectionReason(fake.lifecycle.assertScratchProven(leaseId))).toContain(
    "slot must be retired: sandbox scratch mounts could not be proven",
  );
  expect(fake.retired).toEqual(new Set([leaseId]));
});

// Kills: retiring a lease because a workspace sync held its unit paused when the check ran, or
// retrying any other refusal.
test("the scratch check retries while the unit is paused", async () => {
  let paused = 2;
  const improper = {
    code: 255,
    stderr: encoder.encode(
      "Error: can only create exec sessions on running containers: container state improper",
    ),
  };
  const fake = fakeLifecycle((argv) => {
    if (argv.at(-1) !== SCRATCH_CHECK_NAME) return {};
    if (paused > 0) {
      paused -= 1;
      return improper;
    }
    return { stdout: encoder.encode(output()) };
  });
  await created(fake);
  await fake.lifecycle.start(leaseId);
  await fake.lifecycle.assertScratchProven(leaseId);
  expect(fake.calls.filter(({ argv }) => argv.at(-1) === SCRATCH_CHECK_NAME)).toHaveLength(3);
  const refused = fakeLifecycle((argv) =>
    argv.at(-1) === SCRATCH_CHECK_NAME
      ? { code: 125, stderr: encoder.encode("no such container") }
      : {},
  );
  await created(refused);
  await refused.lifecycle.start(leaseId);
  expect(await rejectionReason(refused.lifecycle.assertScratchProven(leaseId))).toContain(
    "slot must be retired",
  );
  expect(refused.calls.filter(({ argv }) => argv.at(-1) === SCRATCH_CHECK_NAME)).toHaveLength(1);
});

// Kills: an exec that runs before the scratch check of the unit's latest start has settled, or
// one that settles on a check a later reap has replaced.
test("an exec waits for the latest start's scratch check", async () => {
  let text = output();
  const pending: (() => void)[] = [];
  const fake = fakeLifecycle(
    scratchAnswer(() => text),
    (argv) =>
      argv.at(-1) === SCRATCH_CHECK_NAME
        ? new Promise<void>((resolve) => pending.push(resolve))
        : Promise.resolve(),
  );
  await created(fake);
  await fake.lifecycle.start(leaseId);
  let settled = false;
  const proven = fake.lifecycle.assertScratchProven(leaseId).then(() => {
    settled = true;
  });
  await Bun.sleep(10);
  expect(settled).toBe(false);
  // A reap lands while the exec waits: the exec settles on the reaped unit's check.
  text = output({ tmpInodes: 1 });
  const reaped = fake.lifecycle.reap(leaseId);
  pending.shift()?.();
  await reaped;
  await Bun.sleep(10);
  expect(settled).toBe(false);
  pending.shift()?.();
  expect(await rejectionReason(proven)).toContain("probe tmpfs inodes for /tmp");
});

// Kills: an orphaned first volume when the second create fails, or a podman create failure that
// silently drops an unproven volume removal.
test("a failed unit create reports volumes it could not remove", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const fake = fakeLifecycle((argv) => {
      if (argv[0] === "create") return { code: 125, stderr: encoder.encode("create failed") };
      if (argv[0] === "volume" && argv[1] === "exists") return { code: 1 };
      if (argv[0] === "volume" && argv[1] === "remove" && fake.calls.length > 5)
        return { code: 125, stderr: encoder.encode("volume is busy") };
      if (argv[0] === "volume" && argv[1] === "remove")
        return { code: 1, stderr: encoder.encode("no such volume") };
      return {};
    });
    const reason = await rejectionReason(created(fake));
    expect(reason).toContain("Podman create isolation unit");
    expect(reason).toContain("Podman unit tmpfs volume removal");
    expect(errors).toHaveBeenCalled();
  } finally {
    errors.mockRestore();
  }
});

// Kills: a sweep that removes the volumes of a unit being created, or leaves an orphan behind.
test("the orphan volume sweep skips units this process owns", async () => {
  let dangling = "cell-orphan-tmp\ncell-orphan-home\ncell-scratch-lease-tmp\nunrelated-tmp\n";
  const fake = fakeLifecycle((argv) =>
    argv[0] === "volume" && argv[1] === "ls"
      ? { stdout: encoder.encode(dangling) }
      : argv[0] === "volume" && argv[1] === "remove" && argv[2]?.startsWith("cell-scratch") === true
        ? { code: 1, stderr: encoder.encode("no such volume") }
        : argv[0] === "volume" && argv[1] === "exists"
          ? { code: 1 }
          : {},
  );
  await created(fake);
  const before = fake.calls.length;
  expect(await fake.lifecycle.sweepOrphanVolumes()).toEqual({
    removed: ["cell-orphan-tmp", "cell-orphan-home"],
    failed: [],
  });
  expect(fake.calls.slice(before).map(({ argv }) => argv.join(" "))).toEqual([
    "volume ls --filter dangling=true --format {{.Name}}",
    "volume remove cell-orphan-tmp",
    "volume remove cell-orphan-home",
  ]);
  // Once the unit's removal is proven it is no longer owned, and its volumes are fair game.
  expect(await fake.lifecycle.remove(unit)).toEqual({ removed: true });
  dangling = "cell-scratch-lease-tmp\n";
  expect((await fake.lifecycle.sweepOrphanVolumes()).removed).toEqual(["cell-scratch-lease-tmp"]);
});

// Kills: a release that reports a unit removed while its tmpfs volumes survive (the slot is then
// reused over them), or one that stops guarding those volumes from the orphan sweep. The mutation
// is remove() returning { removed: true } or dropping the unit's ownership after a failed volume
// removal; release then resolves, the lease is not retired, and the sweep removes the volumes.
test("a release whose tmpfs volumes survive retires the lease and keeps them owned", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const fake = fakeLifecycle((argv) => {
      if (argv[0] === "volume" && argv[1] === "remove")
        return { code: 125, stderr: encoder.encode("volume is busy") };
      if (argv[0] === "volume" && argv[1] === "ls")
        return { stdout: encoder.encode("cell-scratch-lease-tmp\ncell-scratch-lease-home\n") };
      return {};
    });
    await created(fake);
    expect(await rejectionReason(fake.lifecycle.release(leaseId))).toContain(
      "slot must be retired: Podman unit tmpfs volume removal failed with exit code 125: volume is busy",
    );
    expect(fake.retired).toEqual(new Set([leaseId]));
    expect(fake.lifecycle.hasDependencyLease(leaseId)).toBe(true);
    expect(fake.calls.some(({ argv }) => argv[0] === "rm")).toBe(true);
    expect(await fake.lifecycle.sweepOrphanVolumes()).toEqual({ removed: [], failed: [] });
  } finally {
    errors.mockRestore();
  }
});

// Kills: a lease served with uncapped or host-directory scratch space on its first start.
test("createLease proves the scratch mounts once after start, before the first exec", async () => {
  const state = await harness();
  try {
    const workspaceRoot = join(state.root, "workspaces", leaseId);
    await mkdir(workspaceRoot, { recursive: true });
    await state.backend.createLease({ leaseId, kind: "terminal", limits: capped, workspaceRoot });
    expect((await state.backend.execUnit(execArgs("first"))).code).toBe(0);
    const log = await readFile(state.callLog, "utf8");
    expect(scratchChecks(log)).toBe(1);
    expect(scratchChecks(await readFile(state.argvLog, "utf8"))).toBe(0);
    expect(log.indexOf(SCRATCH_CHECK_NAME)).toBeGreaterThan(log.lastIndexOf("\nstart\n"));
    expect(log.indexOf(SCRATCH_CHECK_NAME)).toBeLessThan(log.indexOf("\ncell-exec\n"));
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a scratch check that lands after a start returns reaching the argv log assertions about
// other calls read, or still running when the state root is removed.
test(
  "a late scratch check stays out of the argv log and settles before cleanup",
  async () => {
    const state = await harness({ scratchCheckDelaySeconds: 0.3 });
    let removed = false;
    try {
      const workspaceRoot = join(state.root, "workspaces", leaseId);
      await mkdir(workspaceRoot, { recursive: true });
      await state.backend.createLease({ leaseId, kind: "terminal", limits: capped, workspaceRoot });
      await writeFile(state.argvLog, "");
      expect(scratchChecks(await readFile(state.callLog, "utf8"))).toBe(0);
      await scratchChecksLogged(state.scratchLog, 1);
      expect(await readFile(state.argvLog, "utf8")).toBe("");
      // A second start's check is still held by the fake when cleanup begins, and cleanup waits.
      await state.backend.reap(leaseId);
      const started = Date.now();
      await cleanup(state.root);
      removed = true;
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      expect(await Bun.file(state.scratchLog).exists()).toBe(false);
    } finally {
      if (!removed) await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: a lease served after its first start found the scratch mounts wrong, or a failed lease
// whose id can be admitted again.
test.each([
  ["type", "probe tmpfs mount for /tmp"],
  ["flags", "probe tmpfs mount for /tmp"],
  ["inodes", "probe tmpfs inodes for /tmp"],
  ["size", "probe tmpfs size for /tmp"],
  ["fail", "Podman scratch mount check"],
] as const)(
  "createLease retires a lease whose scratch check finds %s wrong",
  async (fault, reason) => {
    const state = await harness();
    try {
      const workspaceRoot = join(state.root, "workspaces", leaseId);
      await mkdir(workspaceRoot, { recursive: true });
      await writeFile(join(state.root, "scratch-unproven"), fault);
      const open = (): Promise<unknown> =>
        state.backend.createLease({ leaseId, kind: "terminal", limits: capped, workspaceRoot });
      await open();
      expect(await rejectionReason(state.backend.execUnit(execArgs("first")))).toContain(
        `slot must be retired: sandbox scratch mounts could not be proven: ${reason}`,
      );
      // Nothing ran in the unit, and the lease stays retired.
      expect(await readFile(state.argvLog, "utf8")).not.toContain("\ncell-exec\n");
      expect(await rejectionReason(state.backend.execUnit(execArgs("second")))).toContain(
        "slot must be retired",
      );
      expect(await rejectionReason(open())).toContain("slot must be retired");
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: a probe that never sweeps orphan sandbox volumes, or one that sweeps foreign volumes.
test("the probe sweeps orphan sandbox volumes", async () => {
  const state = await harness();
  try {
    await writeFile(
      join(state.root, "dangling-volumes"),
      "cell-old-tmp\ncell.fetch-old-home\nsomeone-else\ncell-bad/name-tmp\n",
    );
    expect((await state.backend.probe()).available).toBe(true);
    const log = await readFile(state.argvLog, "utf8");
    expect(log).toContain("\nvolume\nls\n--filter\ndangling=true\n");
    expect(log).toContain("\nvolume\nremove\ncell-old-tmp\n");
    expect(log).toContain("\nvolume\nremove\ncell.fetch-old-home\n");
    expect(log).not.toContain("\nvolume\nremove\nsomeone-else\n");
    expect(log).not.toContain("cell-bad/name-tmp\n--");
  } finally {
    await cleanup(state.root);
  }
});
