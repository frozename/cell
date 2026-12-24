import {
  type IsolationLeaseOptions,
  PrepareInputError,
  SyncReject,
  SyncUnavailable,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  dependencyHarness,
  encoder,
  inputs,
  openLease,
  relax,
  signal,
  tuple,
  writeModules,
} from "./dependency-fixtures.js";
import {
  argumentLogged,
  cleanup,
  failure,
  FAKE_LOG_TEST_TIMEOUT_MS,
  limits,
  rejectionReason,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";

const members = ["packages/a", "packages/b", "packages/empty"];
const views = { ...tuple, members };
const memberInputs = {
  ...inputs,
  members: members.map((path) => ({ path, manifest: encoder.encode("{}") })),
};

function spawnOptions(
  execId = "command",
): Parameters<Awaited<ReturnType<typeof openLease>>["unit"]["spawn"]>[0] {
  return {
    execId,
    argv: ["/bin/true"],
    cwd: ".",
    env: {},
    stdin: new Blob().stream(),
    signal,
    limits,
  };
}

async function exposureFixture(): Promise<Awaited<ReturnType<typeof dependencyHarness>>> {
  return await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        await mkdir(join(staging, "tree/packages/a/node_modules"), { recursive: true });
        await mkdir(join(staging, "tree/packages/b/node_modules"), { recursive: true });
        return { ok: true };
      },
    },
  });
}

async function stagedLease(
  state: Awaited<ReturnType<typeof exposureFixture>>,
  options: Pick<IsolationLeaseOptions, "beforeUnitReplacement"> = {},
): ReturnType<typeof openLease> {
  const lease = await openLease(state, "dependency-lease", options);
  for (const member of members) await mkdir(join(lease.workspace, member), { recursive: true });
  await lease.dependencies.suspend();
  const result = await lease.dependencies.fill(tuple, memberInputs, signal);
  if (!result.ok) throw new Error(result.detail);
  await lease.dependencies.expose(null);
  return lease;
}

// Kills: launching or restarting processes while the lease container is absent.
test("suspend removes the container and blocks exec and sync without restarting", async () => {
  const state = await dependencyHarness();
  try {
    const { dependencies, unit } = await openLease(state);
    await dependencies.suspend();
    expect(dependencies.currentViews()).toBeNull();
    expect(await rejectionReason(unit.spawn(spawnOptions()))).toContain(
      "suspended for dependency prepare",
    );
    if (unit.workspaceApplier === undefined) throw new Error("missing workspace applier");
    expect(await failure(unit.workspaceApplier.removeEntries(["path"]))).toBeInstanceOf(
      SyncUnavailable,
    );
    await state.backend.reap("dependency-lease");
    await unit.kill();
    const argv = await readFile(state.argvLog, "utf8");
    expect(argv).toContain("rm\n--force\n--volumes\n--time\n0\ncell-dependency-lease\n");
    expect(argv.split("\n")).not.toContain("stop");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: treating unproven removal as suspension or leaving the slot reusable.
test("failed removal retires the lease", async () => {
  const state = await dependencyHarness({ removeFailure: true });
  try {
    const { dependencies, unit } = await openLease(state);
    expect(await rejectionReason(dependencies.suspend())).toContain("slot must be retired:");
    expect(await rejectionReason(unit.spawn(spawnOptions()))).toContain("slot must be retired:");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a writable dependency mount. The check cache keys the mounted view by its prepare key and
// members alone, which holds only while no exec in the lease can write the mounted tree.
test("every dependency view mount is read-only", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, unit } = await stagedLease(state);
    await writeFile(state.argvLog, "");
    await dependencies.expose(views);
    const binds = (await readFile(state.argvLog, "utf8"))
      .split("\n")
      .filter((arg) => arg.includes(":/workspace/") && arg.includes("/node_modules"));
    expect(binds).toHaveLength(3);
    for (const bind of binds) expect(bind).toEndWith("/node_modules:ro,nosuid,nodev");
    await unit.cleanup();
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: binding absent member sources, re-exposing an already-mounted tree or recreating after cleanup.
test("exposure orders removal, mountpoint reconciliation and replacement", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, unit } = await stagedLease(state);
    await writeFile(state.argvLog, "");
    await dependencies.expose(views);
    const argv = await readFile(state.argvLog, "utf8");
    expect(argv.indexOf("\nrm\n")).toBeLessThan(argv.indexOf("\nmountpoints\n"));
    expect(argv.indexOf("\nmountpoints\n")).toBeLessThan(argv.indexOf("\ncreate\n"));
    expect(argv.indexOf("\ncreate\n")).toBeLessThan(argv.indexOf("\nstart\n"));
    expect(argv).toContain(":/workspace/packages/a/node_modules:ro,nosuid,nodev");
    expect(argv).not.toContain(":/workspace/packages/empty/node_modules:");
    expect(dependencies.currentViews()).toEqual(views);
    await dependencies.expose({ ...views, members: [...members].reverse() });
    expect(await readFile(state.argvLog, "utf8")).toBe(argv);
    const child = await unit.spawn(spawnOptions());
    expect((await child.exited).rc).toBe(0);
    await unit.cleanup();
    const released = await readFile(state.argvLog, "utf8");
    expect(await rejectionReason(dependencies.expose(views))).toContain(
      "isolation lease is closed",
    );
    expect(await readFile(state.argvLog, "utf8")).toBe(released);
    expect(dependencies.currentViews()).toBeNull();
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: invoking the replacement fence before the old unit is detached or after the replacement
// create starts, leaving a crash window the startup inventory cannot fence.
test("dependency replacement records its fence between detachment and create", async () => {
  const state = await exposureFixture();
  try {
    let marks = 0;
    let removalSeenAtMark: boolean | undefined;
    let createSeenAtMark: boolean | undefined;
    const { dependencies } = await stagedLease(state, {
      beforeUnitReplacement: (): void => {
        marks++;
        if (marks === 2) {
          const argv = readFileSync(state.argvLog, "utf8");
          removalSeenAtMark = argv.includes("rm\n--force");
          createSeenAtMark = argv.includes("\ncreate\n");
        }
      },
    });
    expect(marks).toBe(1);
    await writeFile(state.argvLog, "");
    await dependencies.expose(views);
    expect(marks).toBe(2);
    expect(removalSeenAtMark).toBe(true);
    expect(createSeenAtMark).toBe(false);
    expect(await readFile(state.argvLog, "utf8")).toContain("\ncreate\n");
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: leaving empty mount points, deleting nonempty directories, or retiring on a symlinked member.
test("detachment removes only empty former member mountpoints", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, workspace, unit } = await stagedLease(state);
    await dependencies.expose(views);
    const empty = join(workspace, "packages/a/node_modules");
    const nonempty = join(workspace, "packages/b/node_modules");
    await mkdir(empty);
    await mkdir(nonempty);
    await writeFile(join(nonempty, "local"), "keep");
    await writeFile(state.argvLog, "");
    await dependencies.expose(null);
    expect(await failure(lstat(empty))).toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(nonempty, "local"), "utf8")).toBe("keep");
    const argv = await readFile(state.argvLog, "utf8");
    expect(argv).toContain("/dependencies:/workspace/node_modules:ro,nosuid,nodev");
    expect(argv).not.toContain(":/workspace/packages/b/node_modules:");
    await rm(nonempty, { recursive: true });
    await dependencies.expose({ ...views, members: ["packages/b"] });
    await mkdir(nonempty);
    await rm(join(workspace, "packages/a"), { recursive: true });
    await symlink("b", join(workspace, "packages/a"));
    await writeFile(state.argvLog, "");
    const rejected = await failure(dependencies.expose(views));
    expect(rejected).toBeInstanceOf(PrepareInputError);
    expect(rejected).toMatchObject({ message: "dependency view target changed" });
    expect(dependencies.currentViews()).toBeNull();
    await expectPlaceholder(state.argvLog);
    expect(await failure(lstat(nonempty))).toMatchObject({ code: "ENOENT" });
    expect((await (await unit.spawn(spawnOptions())).exited).rc).toBe(0);
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

async function expectPlaceholder(argvLog: string): Promise<void> {
  const argv = await readFile(argvLog, "utf8");
  expect(argv).toContain("\ncreate\n");
  expect(argv).toContain("/dependencies:/workspace/node_modules:ro,nosuid,nodev");
  expect(argv).not.toContain(":/workspace/packages/");
  expect(argv).toContain("\nstart\n");
}

// Kills: reexpose-skips-after-suspend and stale-view-while-suspended.
test.each([null, views])(
  "re-exposing %j after suspension recreates the container",
  async (view) => {
    const state = await exposureFixture();
    try {
      const { dependencies, unit } = await stagedLease(state);
      await dependencies.expose(view);
      expect(dependencies.currentViews()).toEqual(view);
      await dependencies.suspend();
      expect(dependencies.currentViews()).toBeNull();
      await writeFile(state.argvLog, "");
      await dependencies.expose(view);
      const argv = await readFile(state.argvLog, "utf8");
      expect(argv).toContain("\ncreate\n");
      expect(argv).toContain("\nstart\n");
      expect(dependencies.currentViews()).toEqual(view);
      expect((await (await unit.spawn(spawnOptions())).exited).rc).toBe(0);
    } finally {
      await relax(join(state.root, "dependency-cache"));
      await cleanup(state.root);
    }
  },
);

// Kills: retiring the lease when another lease discards the view before restoration.
test("restoring a discarded view after suspension uses the placeholder", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, workspace, unit } = await stagedLease(state);
    await dependencies.expose(views);
    const oldMount = join(workspace, "packages/a/node_modules");
    await mkdir(oldMount);
    const previous = dependencies.currentViews();
    expect(previous).toEqual(views);
    await dependencies.suspend();
    const other = await openLease(state, "other-lease");
    await other.dependencies.discard(tuple);
    await writeFile(state.argvLog, "");
    await dependencies.expose(previous);
    expect(dependencies.currentViews()).toBeNull();
    await expectPlaceholder(state.argvLog);
    expect(await failure(lstat(oldMount))).toMatchObject({ code: "ENOENT" });
    expect((await (await unit.spawn(spawnOptions())).exited).rc).toBe(0);
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: detaching before resolving a new view or reporting a missing new view as exposed.
test("a missing new view leaves the mounted view and container intact", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, unit } = await stagedLease(state);
    await dependencies.expose(views);
    await writeFile(state.argvLog, "");
    expect(
      await failure(dependencies.expose({ ...views, cacheKey: "c".repeat(64) })),
    ).toMatchObject({
      message: "Dependency view source is absent",
    });
    expect(await readFile(state.argvLog, "utf8")).toBe("");
    expect(dependencies.currentViews()).toEqual(views);
    expect((await (await unit.spawn(spawnOptions())).exited).rc).toBe(0);
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: mountpoint-remove-all.
test("changing member binds preserves retained mountpoints", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, workspace } = await stagedLease(state);
    await dependencies.expose(views);
    const removed = join(workspace, "packages/a/node_modules");
    const retained = join(workspace, "packages/b/node_modules");
    await mkdir(removed);
    await mkdir(retained);
    const before = await lstat(retained);
    await writeFile(state.argvLog, "");
    await dependencies.expose({ ...views, members: ["packages/b"] });
    expect(await failure(lstat(removed))).toMatchObject({ code: "ENOENT" });
    expect((await lstat(retained)).ino).toBe(before.ino);
    const argv = await readFile(state.argvLog, "utf8");
    expect(argv).not.toContain(":/workspace/packages/a/node_modules:");
    expect(argv).toContain(":/workspace/packages/b/node_modules:ro,nosuid,nodev");
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: member-nm-not-cleared or unlinking the symlink target instead of the mountpoint.
test("clears planted symlink and file mountpoints before binding", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, workspace } = await stagedLease(state);
    const link = join(workspace, "packages/a/node_modules");
    const file = join(workspace, "packages/b/node_modules");
    const target = join(workspace, "target");
    await writeFile(target, "keep");
    await symlink("../../target", link);
    await writeFile(file, "planted");
    await writeFile(state.argvLog, "");
    await dependencies.expose(views);
    expect(await failure(lstat(link))).toMatchObject({ code: "ENOENT" });
    expect(await failure(lstat(file))).toMatchObject({ code: "ENOENT" });
    expect(await readFile(target, "utf8")).toBe("keep");
    const argv = await readFile(state.argvLog, "utf8");
    expect(argv).toContain(":/workspace/packages/a/node_modules:ro,nosuid,nodev");
    expect(argv).toContain(":/workspace/packages/b/node_modules:ro,nosuid,nodev");
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: member-mount-unchecked.
test("a member on a different mount of the same device is rejected", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, workspace } = await stagedLease(state);
    await writeFile(join(workspace, "packages", ".fixture-other-mount"), "");
    await writeFile(state.argvLog, "");
    expect(await failure(dependencies.expose(views))).toBeInstanceOf(PrepareInputError);
    await expectPlaceholder(state.argvLog);
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: leaving a containerless or unstarted lease usable after replacement fails.
test.each(["create", "start"])("replacement %s failure retires the lease", async (step) => {
  const state = await exposureFixture();
  try {
    const { dependencies, unit } = await stagedLease(state);
    await dependencies.suspend();
    await writeFile(join(state.root, `dependency-${step}-fail`), "");
    expect(await rejectionReason(dependencies.expose(views))).toContain("slot must be retired:");
    expect(await rejectionReason(unit.spawn(spawnOptions()))).toContain("slot must be retired:");
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: dropping the `ctx.lifecycle.assertDependencyLease(leaseId)` guard inside `whileOpen`, so a
// retried expose or suspend on a retired lease re-runs the mountpoint edit and recreates the unit
// once the transient fault clears. The retry would resolve and the argv log would gain commands.
test.each(["expose", "suspend"] as const)(
  "%s on a retired lease is refused without touching the host",
  async (verb) => {
    const state = await exposureFixture();
    try {
      const { dependencies } = await stagedLease(state);
      await dependencies.suspend();
      const fault = join(state.root, "dependency-create-fail");
      await writeFile(fault, "");
      expect(await rejectionReason(dependencies.expose(views))).toContain("slot must be retired:");
      await rm(fault);
      await writeFile(state.argvLog, "");
      const retry = verb === "expose" ? dependencies.expose(views) : dependencies.suspend();
      expect(await rejectionReason(retry)).toContain("slot must be retired:");
      expect(await readFile(state.argvLog, "utf8")).toBe("");
      expect(dependencies.currentViews()).toBeNull();
    } finally {
      await relax(join(state.root, "dependency-cache"));
      await cleanup(state.root);
    }
  },
);

// Kills: sending no managed-view list, or removing a member without a real bind, in the helper batch.
test("a requested removal covering a managed view is refused on the view list alone", async () => {
  const state = await dependencyHarness({
    workspaceHelperScript: 'set -- "$@" record-header',
    dependencyOptions: {
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        await mkdir(join(staging, "tree/packages/a/node_modules"), { recursive: true });
        await mkdir(join(staging, "tree/packages/b/node_modules"), { recursive: true });
        return { ok: true };
      },
    },
  });
  try {
    const { dependencies, workspace, unit } = await stagedLease(state);
    await dependencies.expose(views);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("missing workspace applier");
    await writeFile(join(workspace, "packages/a/file"), "kept");
    await mkdir(join(workspace, "other/node_modules/x"), { recursive: true });
    await writeFile(join(workspace, "other/node_modules/x/index.js"), "dep");
    for (const path of ["packages/a", "packages"]) {
      expect(await failure(applier.removeEntries([path]))).toBeInstanceOf(SyncReject);
      expect(await readFile(join(workspace, "packages/a/file"), "utf8")).toBe("kept");
    }
    await applier.removeEntries(["other"]);
    expect(await failure(lstat(join(workspace, "other")))).toMatchObject({ code: "ENOENT" });
    const frame = await readFile(join(dirname(workspace), "helper-stdin"));
    const header: unknown = JSON.parse(
      frame.subarray(4, 4 + frame.readUInt32BE(0)).toString("utf8"),
    );
    expect(header).toMatchObject({ managedViews: ["packages/a", "packages/b"] });
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: never shrinking the managed-view set to the replacement container's bound members.
test("a requested removal succeeds once the member view is detached", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, workspace, unit } = await stagedLease(state);
    await dependencies.expose(views);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("missing workspace applier");
    await writeFile(join(workspace, "packages/a/file"), "kept");
    await dependencies.expose({ ...views, members: ["packages/b"] });
    expect(await failure(applier.removeEntries(["packages/b"]))).toBeInstanceOf(SyncReject);
    await applier.removeEntries(["packages/a"]);
    expect(await failure(lstat(join(workspace, "packages/a")))).toMatchObject({
      code: "ENOENT",
    });
    await dependencies.expose(null);
    await applier.removeEntries(["packages/b"]);
    expect(await failure(lstat(join(workspace, "packages/b")))).toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: dependency preparation checking only the lease id after direct release.
test.each(["releaseUnit", "killUnit"] as const)(
  "dependency preparation stays bound to its lease across %s",
  async (release) => {
    const state = await exposureFixture();
    try {
      const { dependencies, workspace } = await stagedLease(state);
      await dependencies.expose(views);
      await state.backend[release]("dependency-lease");
      await state.backend.createLease({
        leaseId: "dependency-lease",
        kind: "check",
        limits,
        workspaceRoot: workspace,
      });
      const before = await readFile(state.argvLog, "utf8");
      expect(dependencies.currentViews()).toBeNull();
      expect(await rejectionReason(dependencies.expose(null))).toContain(
        "isolation lease is closed",
      );
      expect(await rejectionReason(dependencies.suspend())).toContain("isolation lease is closed");
      expect(await rejectionReason(dependencies.discard(tuple))).toContain(
        "isolation lease is closed",
      );
      expect(await rejectionReason(dependencies.fill(tuple, inputs, signal))).toContain(
        "isolation lease is closed",
      );
      expect(await rejectionReason(dependencies.readInputs(signal))).toContain(
        "isolation lease is closed",
      );
      expect(await readFile(state.argvLog, "utf8")).toBe(before);
    } finally {
      await relax(join(state.root, "dependency-cache"));
      await cleanup(state.root);
    }
  },
);

// Kills: allowing whole-unit exit cleanup to cross a dependency replacement.
test(
  "a replacement only accepts invocation cleanup from its own container",
  async () => {
    const state = await dependencyHarness({ sleepLongGate: true });
    const resume = (): Promise<void> => writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    let exited: Promise<string> | undefined;
    try {
      const leaseId = "dependency-lease";
      const { dependencies, unit } = await openLease(state, leaseId);
      const options = spawnOptions();
      const child = await state.backend.spawnInStream({
        ...options,
        leaseId,
        stdin: null,
        argv: ["sleep-long"],
        limits: { ...limits, timeoutS: 30 },
      });
      exited = rejectionReason(
        Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]),
      );
      await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
      await dependencies.suspend();
      await dependencies.expose(null);
      expect((await (await unit.spawn(spawnOptions("replacement-command"))).exited).rc).toBe(0);
      await resume();
      expect(await exited).toBe("resolved");
      expect(await readFile(state.argvLog, "utf8")).not.toContain("\nstop\n");
      await unit.cleanup();
    } finally {
      await resume();
      await exited;
      await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: publishing a fill after its lease ceased owning the suspended container.
test("an in-flight fill does not publish after release", async () => {
  const entered = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: async ({ staging }) => {
        entered.resolve(undefined);
        await resume.promise;
        await writeModules(staging);
        return { ok: true };
      },
    },
  });
  try {
    const leaseId = "dependency-lease";
    const { dependencies, workspace } = await openLease(state, leaseId);
    await dependencies.suspend();
    const filling = dependencies.fill(tuple, inputs, signal);
    try {
      await entered.promise;
      await state.backend.releaseUnit(leaseId);
      await state.backend.createLease({ leaseId, kind: "check", limits, workspaceRoot: workspace });
    } finally {
      resume.resolve(undefined);
      expect(await filling).toMatchObject({ ok: false });
    }
    expect(await readFile(state.argvLog, "utf8")).not.toContain("\npublish\n");
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});
