import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  LinuxContainerBackend,
  runPodmanProcess,
} from "#linux-backend";

import { dependencyHarness, fixtureOptions, openLease, signal } from "./dependency-fixtures.js";
import { cleanup, limits, rejectionReason } from "./harness.js";

const LEASE = "lazy-restart";

function emptyListing(): CommandResult {
  return {
    code: 0,
    stdout: new TextEncoder().encode("[]"),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
  };
}

/** A new backend over the same state root with no containers listed: a node restart. */
function restarted(root: string, lazyLeaseContainer = true): LinuxContainerBackend {
  return new LinuxContainerBackend(
    { ...fixtureOptions(root), lazyLeaseContainer },
    {
      run: async (request: CommandRequest): Promise<CommandResult> =>
        request.argv[5] === "ps" ? emptyListing() : await runPodmanProcess(request),
    },
  );
}

async function creates(argvLog: string): Promise<number> {
  const argv = await readFile(argvLog, "utf8").catch(() => "");
  return argv.split("\n--root\n").filter((call) => call.split("\n")[3] === "create").length;
}

// Kills: reporting only Podman containers from the backend inventory, so an unused lazy lease
// looks missing after a restart; or leaving the mark in place once the first use created the
// container, so a container removed later would still be listed live.
test("an unused lazy lease survives a restart and is created at its first use", async () => {
  const state = await dependencyHarness({ dependencyOptions: { lazyLeaseContainer: true } });
  try {
    const { workspace } = await openLease(state, LEASE);
    const backend = restarted(state.root);
    expect(await backend.listLiveLeaseIds()).toEqual(new Set([LEASE]));
    const unit = await backend.createLease({
      leaseId: LEASE,
      kind: "check",
      limits,
      workspaceRoot: workspace,
    });
    expect(await creates(state.argvLog)).toBe(0);
    const child = await unit.spawn({
      execId: "after-restart",
      argv: ["/bin/true"],
      cwd: ".",
      env: {},
      stdin: new Blob().stream(),
      signal,
      limits,
    });
    expect((await child.exited).rc).toBe(0);
    expect(await creates(state.argvLog)).toBe(1);
    expect(await backend.listLiveLeaseIds()).toEqual(new Set());
    expect(await restarted(state.root).listLiveLeaseIds()).toEqual(new Set());
  } finally {
    await cleanup(state.root);
  }
});

// Kills: leaving a lazy lease's mark behind on release, so a released lease is reported live
// after the next restart and holds a slot nothing will ever free.
test("a released unused lazy lease leaves no mark for the next restart", async () => {
  const state = await dependencyHarness({ dependencyOptions: { lazyLeaseContainer: true } });
  try {
    const { unit } = await openLease(state, LEASE);
    await unit.cleanup();
    expect(await restarted(state.root).listLiveLeaseIds()).toEqual(new Set());
  } finally {
    await cleanup(state.root);
  }
});

// Kills: leaving the mark of a createLease whose registration was refused, so a lease that never
// existed is reported live after the next restart and holds a slot nothing will ever free.
test("a createLease refused at registration leaves no mark for the next restart", async () => {
  // The fake Podman holds the rm of this lease name, so the release keeps the lease closing.
  const leaseId = "dependency-lease";
  const state = await dependencyHarness({ dependencyOptions: { lazyLeaseContainer: true } });
  const flag = (name: string): Promise<void> => writeFile(join(state.root, name), "");
  try {
    const workspace = await state.backend.createWorkspace(leaseId);
    await flag("lease-rm-block");
    const creating = state.backend.createLease({
      leaseId,
      kind: "check",
      limits,
      workspaceRoot: workspace,
    });
    // The release starts after createLease's first check passed, so only registration refuses.
    const releasing = state.backend.releaseUnit(leaseId);
    try {
      expect(await rejectionReason(creating)).toBe("Error: isolation lease is stopping or closed");
    } finally {
      await flag("lease-rm-release");
      await releasing;
    }
    expect(await restarted(state.root).listLiveLeaseIds()).toEqual(new Set());
  } finally {
    await cleanup(state.root);
  }
});

// Kills: taking back the mark on every refused registration, so a concurrent duplicate createLease
// deletes the mark of the lease that did register, and that unused lease looks missing after a
// restart.
test("a refused duplicate createLease keeps the mark of the registered lease", async () => {
  const state = await dependencyHarness({ dependencyOptions: { lazyLeaseContainer: true } });
  try {
    const workspace = await state.backend.createWorkspace(LEASE);
    const options = { leaseId: LEASE, kind: "check", limits, workspaceRoot: workspace } as const;
    // Both calls pass createLease's first check before either registers.
    const [first, second] = await Promise.allSettled([
      state.backend.createLease(options),
      state.backend.createLease(options),
    ]);
    const outcomes = [first.status, second.status].sort();
    expect(outcomes).toEqual(["fulfilled", "rejected"]);
    const refused = first.status === "rejected" ? first : second;
    if (refused.status !== "rejected") throw new Error("missing refused createLease");
    expect(String(refused.reason)).toBe("Error: isolation unit name conflict");
    expect(await restarted(state.root).listLiveLeaseIds()).toEqual(new Set([LEASE]));
    const registered = first.status === "fulfilled" ? first : second;
    if (registered.status === "fulfilled") await registered.value.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

function marked(root: string): Promise<boolean> {
  return Bun.file(join(root, "uncreated-leases", `cell-${LEASE}`)).exists();
}

// Kills: clearing the mark only at the create of a lease this process registered lazily, so an
// eager create after a restart leaves the previous run's mark behind and the lease is reported
// live after its container is removed.
test("an eager create after a restart clears the previous run's mark", async () => {
  const state = await dependencyHarness({ dependencyOptions: { lazyLeaseContainer: true } });
  try {
    const { workspace } = await openLease(state, LEASE);
    expect(await marked(state.root)).toBe(true);
    const unit = await restarted(state.root, false).createLease({
      leaseId: LEASE,
      kind: "check",
      limits,
      workspaceRoot: workspace,
    });
    expect(await creates(state.argvLog)).toBe(1);
    expect(await marked(state.root)).toBe(false);
    await unit.cleanup();
    expect(await restarted(state.root).listLiveLeaseIds()).toEqual(new Set());
  } finally {
    await cleanup(state.root);
  }
});

// Kills: dropping the previous run's mark at a create that a name conflict refused, so a lease
// that still has no container of its own loses the record that keeps it live.
test("a name conflict at an eager create after a restart keeps the previous run's mark", async () => {
  const state = await dependencyHarness({
    createConflict: true,
    dependencyOptions: { lazyLeaseContainer: true },
  });
  try {
    const { workspace } = await openLease(state, LEASE);
    const creating = restarted(state.root, false).createLease({
      leaseId: LEASE,
      kind: "check",
      limits,
      workspaceRoot: workspace,
    });
    expect(await rejectionReason(creating)).toContain("isolation unit name conflict");
    expect(await marked(state.root)).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: dropping the mark of a lease this process registered, so discarding an unused lease
// that is still held here makes it look missing after a restart.
test("discarding an unused lease drops only a mark no registration here holds", async () => {
  const state = await dependencyHarness({ dependencyOptions: { lazyLeaseContainer: true } });
  try {
    const { unit } = await openLease(state, LEASE);
    await state.backend.discardUnusedLease(LEASE);
    expect(await marked(state.root)).toBe(true);
    await restarted(state.root).discardUnusedLease(LEASE);
    expect(await marked(state.root)).toBe(false);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});
