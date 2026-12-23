import type { ArchiveEntry } from "@cell/executor";

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import { cleanup, limits, rejectionReason } from "./harness.js";

const members = ["packages/a"];
const views = { ...tuple, members };
const memberInputs = {
  ...inputs,
  members: members.map((path) => ({ path, manifest: encoder.encode("{}") })),
};

async function fixture(
  lazy: boolean | undefined,
  createConflict = false,
): Promise<Awaited<ReturnType<typeof dependencyHarness>>> {
  return await dependencyHarness({
    createConflict,
    dependencyOptions: {
      ...(lazy === undefined ? {} : { lazyLeaseContainer: lazy }),
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        await mkdir(join(staging, "tree/packages/a/node_modules"), { recursive: true });
        return { ok: true };
      },
    },
  });
}

async function waitFor(path: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() >= end) throw new Error("fake Podman did not reach create");
    await Bun.sleep(20);
  }
}

async function logged(path: string): Promise<string> {
  return await readFile(path, "utf8").catch(() => "");
}

/** The leading subcommand of every podman call: each call logs `--root R --runroot R` first. */
function calls(argv: string, subcommand: string): number {
  return argv.split("\n--root\n").filter((call) => call.split("\n")[3] === subcommand).length;
}

function spawnOptions(
  execId: string,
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

function file(path: string): ArchiveEntry {
  const data = encoder.encode("abc");
  return {
    path,
    data,
    size: data.length,
    mode: 0o640,
    sparse: false,
    type: "file",
    mtime: "10.1239",
  };
}

async function prepareLease(
  state: Awaited<ReturnType<typeof fixture>>,
  leaseId: string,
  beforeUnitReplacement?: () => void,
): ReturnType<typeof openLease> {
  const lease = await openLease(
    state,
    leaseId,
    beforeUnitReplacement === undefined ? {} : { beforeUnitReplacement },
  );
  for (const member of members) await mkdir(join(lease.workspace, member), { recursive: true });
  await lease.dependencies.suspend();
  const result = await lease.dependencies.fill(tuple, memberInputs, signal);
  if (!result.ok) throw new Error(result.detail);
  await lease.dependencies.expose(views);
  return lease;
}

// Kills: creating the container at acquire as well as at the first prepare, so a lease pays two
// create lifecycles, or skipping the create so the dependency views never mount.
test("a lease that prepares dependencies spawns podman create exactly once", async () => {
  const state = await fixture(true);
  try {
    const { unit, dependencies } = await prepareLease(state, "lazy-prepare");
    const argv = await logged(state.argvLog);
    expect(calls(argv, "create")).toBe(1);
    expect(calls(argv, "start")).toBe(1);
    expect(argv).toContain(":/workspace/packages/a/node_modules:ro,nosuid,nodev");
    expect(dependencies.currentViews()).toEqual(views);
    const child = await unit.spawn(spawnOptions("after-prepare"));
    expect((await child.exited).rc).toBe(0);
    expect(calls(await logged(state.argvLog), "create")).toBe(1);
    await unit.cleanup();
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: making lazy creation the default, so the new behaviour ships on, or ignoring an
// explicit opt-out or opt-in.
test("a lease creates eagerly by default and lazily only when opted in", async () => {
  const unset = await fixture(undefined);
  try {
    const { unit } = await openLease(unset, "default-eager");
    expect(calls(await logged(unset.argvLog), "create")).toBe(1);
    await unit.cleanup();
  } finally {
    await cleanup(unset.root);
  }
  const lazy = await fixture(true);
  try {
    const { unit } = await openLease(lazy, "opt-in-lazy");
    expect(calls(await logged(lazy.argvLog), "create")).toBe(0);
    await unit.cleanup();
  } finally {
    await cleanup(lazy.root);
  }
  const state = await fixture(false);
  try {
    const lease = await openLease(state, "eager-prepare");
    expect(calls(await logged(state.argvLog), "create")).toBe(1);
    await lease.unit.cleanup();
    const prepared = await prepareLease(state, "eager-prepared");
    expect(calls(await logged(state.argvLog), "create")).toBe(3);
    await prepared.unit.cleanup();
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: creating the container inside createLease, or dropping the replacement fence so a crash
// during the deferred create cannot be fenced by the startup inventory.
test("acquire creates nothing and the first exec creates the unit behind the fence", async () => {
  const state = await fixture(true);
  try {
    let marks = 0;
    const { unit } = await openLease(state, "lazy-exec", {
      beforeUnitReplacement: (): void => {
        marks++;
      },
    });
    expect(calls(await logged(state.argvLog), "create")).toBe(0);
    const child = await unit.spawn(spawnOptions("first"));
    expect((await child.exited).rc).toBe(0);
    const argv = await logged(state.argvLog);
    expect(calls(argv, "create")).toBe(1);
    expect(argv.indexOf("\ncreate\n")).toBeLessThan(argv.indexOf("\nstart\n"));
    expect(argv.indexOf("\nstart\n")).toBeLessThan(argv.indexOf("\nexec\n"));
    expect(marks).toBe(1);
    await (
      await unit.spawn(spawnOptions("second"))
    ).exited;
    expect(calls(await logged(state.argvLog), "create")).toBe(1);
    expect(marks).toBe(1);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: removing or probing a container that was never created, leaking lease state across a
// release before first use, or refusing a later lease that reuses the id.
test("a lease released before first use leaves nothing behind", async () => {
  const state = await fixture(true);
  try {
    const first = await openLease(state, "unused");
    await first.unit.cleanup();
    const argv = await logged(state.argvLog);
    expect(calls(argv, "create")).toBe(0);
    expect(calls(argv, "rm")).toBe(0);
    expect(calls(argv, "volume")).toBe(0);
    expect(await rejectionReason(first.unit.spawn(spawnOptions("late")))).toContain("closed");
    const again = {
      unit: await state.backend.createLease({
        leaseId: "unused",
        kind: "check",
        limits,
        workspaceRoot: first.workspace,
      }),
    };
    const child = await again.unit.spawn(spawnOptions("reused"));
    expect((await child.exited).rc).toBe(0);
    await again.unit.cleanup();
    expect(calls(await logged(state.argvLog), "create")).toBe(1);
    expect(calls(await logged(state.argvLog), "rm")).toBe(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: pausing, reaping or restarting a container that does not exist yet, or creating one
// while a workspace sync runs.
test("workspace sync and reap on an uncreated lease touch no container", async () => {
  const state = await fixture(true);
  try {
    const { unit, workspace } = await openLease(state, "sync-first");
    if (unit.workspaceApplier === undefined) throw new Error("missing workspace applier");
    await unit.workspaceApplier.installEntries([file("new")]);
    await state.backend.reap("sync-first");
    expect(await readFile(join(workspace, "new"), "utf8")).toBe("abc");
    const argv = await logged(state.argvLog);
    for (const subcommand of ["create", "start", "stop", "pause", "unpause", "rm"])
      expect(calls(argv, subcommand)).toBe(0);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: deciding the pause from workloadProvenStopped alone, so a sync on an uncreated lease of a
// kind whose workload is never proven stopped pauses a container that does not exist yet.
test("workspace sync on an uncreated terminal lease pauses no container", async () => {
  const state = await fixture(true);
  try {
    const leaseId = "sync-terminal";
    const workspace = await state.backend.createWorkspace(leaseId);
    const unit = await state.backend.createLease({
      leaseId,
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    if (unit.workspaceApplier === undefined) throw new Error("missing workspace applier");
    await unit.workspaceApplier.installEntries([file("new")]);
    expect(await readFile(join(workspace, "new"), "utf8")).toBe("abc");
    const argv = await logged(state.argvLog);
    for (const subcommand of ["create", "pause", "unpause"])
      expect(calls(argv, subcommand)).toBe(0);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: letting a workspace batch start while the first create holds the lease, so the batch
// writes the workspace unpaused as the new container starts, or pauses one that does not exist.
test("a workspace sync during the first create is refused and pauses nothing", async () => {
  const state = await fixture(true);
  try {
    const { unit, workspace } = await openLease(state, "sync-during-create");
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("missing workspace applier");
    await writeFile(join(state.root, "lease-create-block"), "");
    const spawned = unit.spawn(spawnOptions("first"));
    try {
      await waitFor(join(state.root, "lease-create-entered"));
      expect(await rejectionReason(applier.installEntries([file("new")]))).toContain(
        "workspace lease is stopping or closed",
      );
    } finally {
      await writeFile(join(state.root, "lease-create-release"), "");
    }
    expect((await (await spawned).exited).rc).toBe(0);
    const argv = await logged(state.argvLog);
    for (const subcommand of ["pause", "unpause"]) expect(calls(argv, subcommand)).toBe(0);
    expect(await Bun.file(join(workspace, "new")).exists()).toBe(false);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: materializing a suspended lease without its views, which would force a second create.
test("a suspended uncreated lease refuses exec and creates nothing", async () => {
  const state = await fixture(true);
  try {
    const { unit, dependencies } = await openLease(state, "suspended-first");
    await dependencies.suspend();
    expect(await rejectionReason(unit.spawn(spawnOptions("blocked")))).toContain("suspended");
    expect(calls(await logged(state.argvLog), "create")).toBe(0);
    await unit.cleanup();
    expect(calls(await logged(state.argvLog), "create")).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: creating a container for an exec the executor already cancelled, or launching it after.
test("an exec cancelled before the first use creates no container", async () => {
  const state = await fixture(true);
  try {
    const { unit } = await openLease(state, "cancelled-first");
    const controller = new AbortController();
    controller.abort();
    const options = { ...spawnOptions("cancelled"), signal: controller.signal };
    expect(await rejectionReason(unit.spawn(options))).toContain("cancelled before launch");
    expect(calls(await logged(state.argvLog), "create")).toBe(0);
    await unit.cleanup();
    expect(calls(await logged(state.argvLog), "rm")).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a targeted kill that finds the exec unknown while the first create is in flight and
// returns, so the command launches after the kill reported success.
test("a kill during the first create stops the exec from launching", async () => {
  const state = await fixture(true);
  try {
    const { unit } = await openLease(state, "kill-during-create");
    await writeFile(join(state.root, "lease-create-block"), "");
    const spawned = rejectionReason(unit.spawn(spawnOptions("doomed")));
    await waitFor(join(state.root, "lease-create-entered"));
    await unit.kill("doomed");
    await writeFile(join(state.root, "lease-create-release"), "");
    expect(await spawned).toContain("cancelled before launch");
    expect(calls(await logged(state.argvLog), "exec")).toBe(0);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: clearing the uncreated marker before the create is owned, so a Podman name conflict at
// the first exec force-removes a container that existed before the lease.
test("a name conflict at the first exec removes nothing", async () => {
  const state = await fixture(true, true);
  try {
    const { unit } = await openLease(state, "conflict-first");
    expect(await rejectionReason(unit.spawn(spawnOptions("first")))).toContain(
      "isolation unit name conflict: container name is already in use",
    );
    await unit.cleanup();
    const argv = await logged(state.argvLog);
    expect(calls(argv, "rm")).toBe(0);
    expect(argv).not.toContain("--force");
  } finally {
    await cleanup(state.root);
  }
});
