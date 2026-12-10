import { SyncUnavailable } from "@cell/executor";
import { expect, test } from "bun:test";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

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
import { cleanup, failure, limits, rejectionReason } from "./harness.js";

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
): ReturnType<typeof openLease> {
  const lease = await openLease(state);
  for (const member of members) await mkdir(join(lease.workspace, member), { recursive: true });
  const result = await lease.dependencies.fill(tuple, memberInputs, signal);
  if (!result.ok) throw new Error(result.detail);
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
    expect(argv.split("\n")).not.toContain("restart");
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

// Kills: leaving empty mount points, deleting nonempty directories, or binding through a symlinked member.
test("detachment removes only empty former member mountpoints", async () => {
  const state = await exposureFixture();
  try {
    const { dependencies, workspace } = await stagedLease(state);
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
    await rm(join(workspace, "packages/a"), { recursive: true });
    await symlink("b", join(workspace, "packages/a"));
    expect(await rejectionReason(dependencies.expose(views))).toContain(
      "slot must be retired: dependency view target changed",
    );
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
