import type { Socket } from "node:net";

import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";

import { ContainerLifecycle, LeaseTeardown } from "#linux-backend";
import { WorkspaceBatchGate } from "#linux-workspace-applier";

import { dependencyHarness, inputs, openLease, signal, tuple } from "./dependency-fixtures.js";
import { eagerOnlyMarks } from "./eager-only-marks.js";
import { cleanup, rejectionReason } from "./harness.js";

const raceLease = "dependency-lease";

async function waitFor(path: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() >= end) throw new Error("fake Podman did not reach start");
    await Bun.sleep(20);
  }
}

// Kills: a fetch unit surviving lease release.
test("lease cleanup removes the registered fetch unit before the lease container", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  const resume = (): Promise<void> => writeFile(join(f.root, "fetch-start-release"), "");
  try {
    const { unit, dependencies } = await openLease(f);
    await dependencies.suspend();
    await writeFile(join(f.root, "fetch-start-block"), "");
    const filling = dependencies.fill(tuple, inputs, signal);
    try {
      await waitFor(join(f.root, "fetch-started"));
      const before = (await readFile(f.argvLog, "utf8")).length;
      await unit.cleanup();
      const release = (await readFile(f.argvLog, "utf8")).slice(before);
      expect(release.match(/rm\n--force\n--volumes\n--time\n0\n[^\n]+/gu)).toEqual([
        "rm\n--force\n--volumes\n--time\n0\ncell.fetch-dependency-lease",
        "rm\n--force\n--volumes\n--time\n0\ncell-dependency-lease",
      ]);
    } finally {
      await resume();
      expect(await filling).toMatchObject({ ok: false, reason: "aborted" });
    }
    expect(await readdir(join(f.root, "dependency-cache", "staging"))).toEqual([]);
    expect(await readdir(control)).toEqual([]);
  } finally {
    await cleanup(control);
    await cleanup(f.root);
  }
});

async function connectToProxy(path: string): Promise<string> {
  const client = connect(path);
  try {
    await once(client, "connect");
    return "connected";
  } catch (error) {
    if (error instanceof Error && "code" in error) return String(error.code);
    throw error;
  } finally {
    client.destroy();
  }
}

// Kills: trusting incidental "container ... not found" stderr, leaving the proxy listening after
// unproven removal, or removing the bind sources without proof.
test("unproven fetch removal retires the lease and closes the proxy before release", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  const resume = (): Promise<void> => writeFile(join(f.root, "fetch-start-release"), "");
  let client: Socket | undefined;
  try {
    const { dependencies } = await openLease(f);
    await dependencies.suspend();
    await writeFile(join(f.root, "fetch-start-block"), "");
    await writeFile(join(f.root, "fetch-rm-fail"), "");
    const filling = rejectionReason(dependencies.fill(tuple, inputs, signal));
    await waitFor(join(f.root, "fetch-started"));
    const controls = await readdir(control);
    expect(controls).toHaveLength(1);
    const [leaf] = controls;
    if (leaf === undefined) throw new Error("fetch control directory missing");
    const socketPath = join(control, leaf, "proxy.sock");
    client = connect(socketPath);
    await once(client, "connect");
    client.resume();
    let peerClosed = false;
    client.once("close", () => {
      peerClosed = true;
    });
    await resume();
    expect(await filling).toMatch(/^Error: slot must be retired:/u);
    expect(["ENOENT", "ECONNREFUSED"]).toContain(await connectToProxy(socketPath));
    expect(peerClosed).toBe(true);
    expect(await rejectionReason(dependencies.fill(tuple, inputs, signal))).toContain(
      "slot must be retired:",
    );
    expect(await readdir(control)).toEqual(controls);
    const staging = join(f.root, "dependency-cache", "staging");
    const stages = await readdir(staging);
    expect(stages).toHaveLength(1);
    const before = (await readFile(f.argvLog, "utf8")).length;
    expect(await rejectionReason(f.backend.releaseUnit("dependency-lease"))).toMatch(
      /^Error: slot must be retired:/u,
    );
    const release = (await readFile(f.argvLog, "utf8")).slice(before);
    expect(release).toContain("rm\n--force\n--volumes\n--time\n0\ncell.fetch-dependency-lease");
    expect(release).toContain("container\nexists\ncell.fetch-dependency-lease");
    expect(release).not.toContain("\ncell-dependency-lease\n");
    expect(await readdir(control)).toEqual(controls);
    expect(await readdir(staging)).toEqual(stages);
  } finally {
    client?.destroy();
    await resume();
    await rm(join(f.root, "fetch-rm-fail"), { force: true });
    await f.backend.releaseUnit("dependency-lease");
    await cleanup(control);
    await cleanup(f.root);
  }
});

// Kills: relying on the memoized startup sweep to reclaim residue, or sweeping an active fill.
test.each(["release", "sweep"] as const)("%s reclaims only the failed fill", async (prover) => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  const flag = (name: string): Promise<void> => writeFile(join(f.root, name), "");
  const staging = join(f.root, "dependency-cache", "staging");
  try {
    const first = await openLease(f);
    const other = await openLease(f, "other");
    await first.dependencies.suspend();
    await other.dependencies.suspend();
    await flag("dependency-create-fail");
    expect(await first.dependencies.fill(tuple, inputs, signal)).toMatchObject({
      ok: false,
      detail: "Dependency fetch unit unavailable",
    });
    expect(await readdir(staging)).toEqual([]);
    await rm(join(f.root, "dependency-create-fail"));
    await flag("fetch-rm-fail");
    expect(await rejectionReason(first.dependencies.fill(tuple, inputs, signal))).toContain(
      "slot must be retired:",
    );
    const residue = await readdir(staging);
    const residueControl = await readdir(control);
    expect(residue).toHaveLength(1);
    expect(residueControl).toHaveLength(1);

    await rm(join(f.root, "fetch-rm-fail"));
    await flag("fetch-create-block");
    const filling = other.dependencies.fill(tuple, inputs, signal);
    try {
      await waitFor(join(f.root, "fetch-create-entered"));
      const active = (await readdir(staging)).filter((leaf) => !residue.includes(leaf));
      const activeControl = (await readdir(control)).filter(
        (leaf) => !residueControl.includes(leaf),
      );
      expect(active).toHaveLength(1);
      expect(activeControl).toHaveLength(1);
      if (prover === "release") await first.unit.cleanup();
      else await f.backend.probe();
      expect(await readdir(staging)).toEqual(active);
      expect(await readdir(control)).toEqual(activeControl);
      const [activeStage] = active;
      if (activeStage === undefined) throw new Error("active staging directory missing");
      expect(
        Uint8Array.from(await readFile(join(staging, activeStage, "tree", "package.json"))),
      ).toEqual(Uint8Array.from(inputs.rootManifest));
      const log = await readFile(f.argvLog, "utf8");
      // The first probe also lists the probe units of earlier processes.
      expect(log.match(/^ps\n--all\n(?!--filter\nname=\^cell\.probe-$)/gmu)).toHaveLength(1);
    } finally {
      await flag("fetch-create-release");
      await filling;
    }
  } finally {
    await rm(join(f.root, "fetch-rm-fail"), { force: true });
    await f.backend.releaseUnit(raceLease);
    await cleanup(control);
    await cleanup(f.root);
  }
});

// Kills: failing release on a residue cleanup error or forgetting the residue after that error.
test("a failed staging reclamation is retried by the next orphan sweep", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  const staging = join(f.root, "dependency-cache", "staging");
  const rmFailure = join(f.root, "fetch-rm-fail");
  const cleanupFailure = join(f.root, "staging-rm-fail");
  try {
    const { dependencies, unit } = await openLease(f);
    await dependencies.suspend();
    await writeFile(rmFailure, "");
    expect(await rejectionReason(dependencies.fill(tuple, inputs, signal))).toContain(
      "slot must be retired:",
    );
    const residue = await readdir(staging);
    expect(residue).toHaveLength(1);
    await rm(rmFailure);
    await writeFile(cleanupFailure, "");
    await unit.cleanup();
    expect(await readdir(staging)).toEqual(residue);
    expect(await readdir(control)).toEqual([]);
    await rm(cleanupFailure);
    await f.backend.probe();
    expect(await readdir(staging)).toEqual([]);
  } finally {
    await rm(rmFailure, { force: true });
    await f.backend.releaseUnit(raceLease);
    await cleanup(control);
    await cleanup(f.root);
  }
});

// Kills: replacing the retirement sentinel with an aborted fill when the lifetime has ended.
test("lifetime abort does not mask unproven fetch removal", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  const abort = new AbortController();
  try {
    const { dependencies } = await openLease(f);
    await dependencies.suspend();
    await writeFile(join(f.root, "fetch-start-block"), "");
    await writeFile(join(f.root, "fetch-rm-fail"), "");
    const outcome = rejectionReason(dependencies.fill(tuple, inputs, abort.signal));
    try {
      await waitFor(join(f.root, "fetch-started"));
    } finally {
      abort.abort();
      await writeFile(join(f.root, "fetch-start-release"), "");
    }
    expect(await outcome).toContain("slot must be retired:");
  } finally {
    await rm(join(f.root, "fetch-rm-fail"), { force: true });
    await f.backend.releaseUnit(raceLease);
    await cleanup(control);
    await cleanup(f.root);
  }
});

// Kills: proving release removal before an in-flight create settles, or starting the
// fetch while release is removing the lease container.
test("release waits for fetch create and proves removal before removing the lease", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  const flag = (name: string): Promise<void> => writeFile(join(f.root, name), "");
  try {
    const { unit, dependencies } = await openLease(f);
    await dependencies.suspend();
    await flag("fetch-create-block");
    await flag("lease-rm-block");
    const filling = dependencies.fill(tuple, inputs, signal);
    let releasing: Promise<void> | undefined;
    try {
      await waitFor(join(f.root, "fetch-create-entered"));
      const beforeRelease = (await readFile(f.argvLog, "utf8")).length;
      releasing = unit.cleanup();
      await Bun.sleep(100);
      expect((await readFile(f.argvLog, "utf8")).slice(beforeRelease)).not.toContain(
        "rm\n--force\n--volumes\n--time\n0\n",
      );
      await flag("fetch-create-release");
      await waitFor(join(f.root, "lease-rm-entered"));
      expect(await filling).toMatchObject({ ok: false, reason: "aborted" });
      const release = (await readFile(f.argvLog, "utf8")).slice(beforeRelease);
      expect(release).not.toContain("start\n--attach\ncell.fetch-" + raceLease);
      expect(release.match(/rm\n--force\n--volumes\n--time\n0\n[^\n]+/gu)).toEqual([
        "rm\n--force\n--volumes\n--time\n0\ncell.fetch-" + raceLease,
        "rm\n--force\n--volumes\n--time\n0\ncell-" + raceLease,
      ]);
    } finally {
      await flag("fetch-create-release");
      await flag("lease-rm-release");
      await Promise.all([filling, releasing]);
    }
  } finally {
    await cleanup(control);
    await cleanup(f.root);
  }
});

function suspendedLifecycle(
  teardown: LeaseTeardown,
  cancelWorkspaceBatch: () => Promise<void>,
): ContainerLifecycle {
  return new ContainerLifecycle({
    base: (argv) => ({ argv, env: {} }),
    run: () => Promise.reject(new Error("unexpected Podman command")),
    dependencyRoot: "/state/dependencies",
    uncreatedLeases: eagerOnlyMarks,
    cgroupParentSlice: undefined,
    kinds: new Map([[raceLease, "check"]]),
    invocations: new Map(),
    suspended: new Set([raceLease]),
    managedViews: new Map(),
    retiredLeases: new Set(),
    teardown,
    workspaceGate: new WorkspaceBatchGate(),
    cancelWorkspaceBatch,
  });
}

// Kills: closing-not-marked even when the failed teardown has left the queue.
test("a failed release keeps fetch closed until release can be retried", async () => {
  const teardown = new LeaseTeardown();
  const lifecycle = suspendedLifecycle(teardown, () => Promise.reject(new Error("cancel failed")));
  expect(lifecycle.fetchOpen(raceLease)).toBe(true);
  expect(await rejectionReason(lifecycle.release(raceLease))).toContain("cancel failed");
  expect(teardown.busy(raceLease)).toBe(false);
  expect(lifecycle.hasDependencyLease(raceLease)).toBe(true);
  expect(lifecycle.fetchOpen(raceLease)).toBe(false);
  expect(await rejectionReason(lifecycle.beginFetch(raceLease))).toContain(
    "isolation lease is closed",
  );
});

// Kills: fetch-ignores-teardown-busy, or fetchOpen ignoring a non-release teardown.
test("queued lease teardown prevents fetch registration", async () => {
  const teardown = new LeaseTeardown();
  const lifecycle = suspendedLifecycle(teardown, () => Promise.resolve());
  const resume = Promise.withResolvers<undefined>();
  const stopping = teardown.stop(raceLease, () => resume.promise);
  try {
    expect(lifecycle.fetchOpen(raceLease)).toBe(false);
    expect(await rejectionReason(lifecycle.beginFetch(raceLease))).toContain(
      "isolation lease is closed",
    );
  } finally {
    resume.resolve(undefined);
    await stopping;
  }
  expect(lifecycle.fetchOpen(raceLease)).toBe(true);
  expect(await lifecycle.beginFetch(raceLease)).toBe("cell.fetch-" + raceLease);
});

// Kills: startup staging sweep reaping foreign names, non-direct children, or symlinks.
test("startup sweep removes only direct staging directories named for fills", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const f = await dependencyHarness({ dependencyOptions: { dependencyFetchControlRoot: control } });
  try {
    const { dependencies } = await openLease(f);
    await dependencies.suspend();
    const cache = join(f.root, "dependency-cache");
    const staging = join(cache, "staging");
    const foreign = join(staging, "foreign");
    await mkdir(cache, { mode: 0o700 });
    await mkdir(staging, { mode: 0o700 });
    await mkdir(join(foreign, "b".repeat(32)), { recursive: true });
    await mkdir(join(staging, "a".repeat(32)));
    await symlink(foreign, join(staging, "c".repeat(32)));
    await writeFile(join(staging, "d".repeat(32)), "keep");
    await writeFile(join(f.root, "dependency-create-fail"), "");
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
    expect((await readdir(staging)).sort()).toEqual(["c".repeat(32), "d".repeat(32), "foreign"]);
    expect(await readdir(foreign)).toEqual(["b".repeat(32)]);
    expect(await readFile(join(staging, "d".repeat(32)), "utf8")).toBe("keep");
  } finally {
    await cleanup(control);
    await cleanup(f.root);
  }
});
