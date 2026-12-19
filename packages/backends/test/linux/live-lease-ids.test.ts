import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  safeLeaseName,
} from "#linux-backend";

import { dependencyHarness } from "./dependency-fixtures.js";
import { cleanup, harness } from "./harness.js";

async function withInventory(
  script: string,
  check: (list: () => Promise<ReadonlySet<string>>) => Promise<void>,
  timeout = false,
): Promise<void> {
  const requests: CommandRequest[] = [];
  const { backend, root } = await harness({
    internals: {
      run: async (request): Promise<CommandResult> => {
        requests.push(request);
        const result = await runPodmanProcess(timeout ? { ...request, timeoutMs: 50 } : request);
        return timeout ? { ...result, code: 0 } : result;
      },
    },
  });
  try {
    await writeFile(join(root, "bin", "podman"), `#!/bin/sh\n${script}\n`);
    await check(() => backend.listLiveLeaseIds());
    expect(requests).toHaveLength(1);
    const [request] = requests;
    if (request === undefined) throw new Error("inventory did not invoke Podman");
    expect(request.argv.slice(5)).toEqual(["ps", "--all", "--format", "json"]);
    expect(request.timeoutMs).toBeGreaterThan(0);
    expect(request.outputMaxBytes).toBeGreaterThan(0);
  } finally {
    await cleanup(root);
  }
}

function commandResult(stdout: string): CommandResult {
  return {
    code: 0,
    stdout: new TextEncoder().encode(stdout),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
  };
}

interface OrphanReclaim {
  orphanPresent: boolean;
  readonly removals: string[];
  readonly absenceProofs: string[];
}

function orphanInventory(orphanPresent: boolean): CommandResult {
  const names = orphanPresent ? ["cell.fetch-orphan", "cell-main"] : ["cell-main"];
  return commandResult(JSON.stringify(names.map((name) => ({ Names: [name] }))));
}

function removeOrphan(argv: readonly string[], reclaim: OrphanReclaim): CommandResult {
  const name = argv.at(-1);
  if (name !== undefined) reclaim.removals.push(name);
  if (name === "cell.fetch-orphan") reclaim.orphanPresent = false;
  return commandResult("");
}

function proveOrphanAbsent(argv: readonly string[], reclaim: OrphanReclaim): CommandResult {
  const name = argv.at(-1);
  if (name !== undefined) reclaim.absenceProofs.push(name);
  return { ...commandResult(""), code: reclaim.orphanPresent ? 0 : 1 };
}

// Kills: leaving a crashed fetch unit in place at startup, so inventory reports its lease live
// forever even though no main unit exists, or treating rm success as proof that it is gone.
test("orphan reclamation removes fetch units before inventory", async () => {
  const reclaim: OrphanReclaim = { orphanPresent: true, removals: [], absenceProofs: [] };
  const state = await dependencyHarness({
    internals: {
      run: async (request): Promise<CommandResult> => {
        const argv = request.argv.slice(5);
        if (argv[0] === "ps" && argv.includes("json"))
          return orphanInventory(reclaim.orphanPresent);
        if (argv[0] === "ps") return commandResult("cell.fetch-orphan\ncell-main\n");
        if (argv[0] === "rm") return removeOrphan(argv, reclaim);
        if (argv[0] === "container" && argv[1] === "exists")
          return proveOrphanAbsent(argv, reclaim);
        if (argv[0] === "volume") return commandResult("");
        return await runPodmanProcess(request);
      },
    },
  });
  try {
    await state.backend.reclaimOrphanedUnits();
    expect(reclaim.removals).toEqual(["cell.fetch-orphan"]);
    expect(reclaim.absenceProofs).toEqual(["cell.fetch-orphan"]);
    expect(await state.backend.listLiveLeaseIds()).toEqual(new Set(["main"]));
  } finally {
    await cleanup(state.root);
  }
});

// Kills: listing only running containers, returning names instead of IDs, ignoring lease-owned
// fetch units, or treating a current probe as a lease while missing an ambiguous legacy probe name.
test("inventory lists lease IDs for lease and fetch units, even for stopped containers", async () => {
  const rows = [
    { Names: [safeLeaseName("First_1")], State: "running" },
    { Names: [safeLeaseName("second-2")], State: "exited" },
    { Names: ["cell.fetch-third", "cell-probe-legacy"] },
    { Names: ["other-third", "cell-", "cell-invalid.id", "cell.probe-check", "cell.fetch-"] },
  ];
  await withInventory(`printf '%s' '${JSON.stringify(rows)}'`, async (list) => {
    expect(await list()).toEqual(new Set(["First_1", "second-2", "third", "probe-legacy"]));
  });
});

// Kills: rejecting a pre-existing lease id merely because it starts with the legacy probe prefix.
test("legacy probe-prefixed lease IDs keep their lookup and teardown name", () => {
  expect(safeLeaseName("probe-smoke")).toBe("cell-probe-smoke");
});

// Kills: treating a legitimate empty inventory as an error.
test("an explicit empty Podman inventory proves no containers remain", async () => {
  await withInventory("printf '[]'", async (list) => {
    expect(await list()).toEqual(new Set());
  });
});

// Kills: accepting partial output, a failed command, malformed JSON, or a timed-out command
// whose output looks complete as evidence of absence.
test.each([
  ["non-zero exit", "printf '[]'; exit 125", false],
  ["timeout", "printf '[]'; exec /bin/sleep 3", true],
  [
    "output limit",
    "printf '[]'; /usr/bin/head -c 1100000 /dev/zero | /usr/bin/tr '\\000' ' '",
    false,
  ],
  ["invalid JSON", "printf '['", false],
  ["unexpected row shape", `printf '%s' '[{"Names":[]},{"Names":[42]}]'`, false],
] as const)("inventory rejects %s", async (_scenario, script, timeout) => {
  await withInventory(
    script,
    async (list) => {
      let failure: unknown;
      try {
        await list();
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
    },
    timeout,
  );
});
