import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import {
  type CommandRequest,
  type CommandResult,
  LinuxContainerBackend,
  runPodmanProcess,
} from "#linux-backend";

import { dependencyHarness, fixtureOptions, openLease, signal } from "./dependency-fixtures.js";
import { cleanup, limits } from "./harness.js";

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
function restarted(root: string): LinuxContainerBackend {
  return new LinuxContainerBackend(
    { ...fixtureOptions(root), lazyLeaseContainer: true },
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
