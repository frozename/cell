import { expect, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  sweepDependencyFetchContainers,
} from "#linux-backend";

import { fake, leaseId, name } from "./fetch-unit-fixture.js";

type Commands = Parameters<typeof sweepDependencyFetchContainers>[0];

function commandResult(stdout = "", patch: Partial<CommandResult> = {}): CommandResult {
  return {
    code: 0,
    stdout: new TextEncoder().encode(stdout),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...patch,
  };
}

function commands(
  run: (request: CommandRequest) => Promise<CommandResult>,
  onBase?: (argv: readonly string[]) => void,
): Commands {
  return {
    base(argv: readonly string[], extras: Partial<CommandRequest> = {}): CommandRequest {
      onBase?.(argv);
      return { argv, env: {}, ...extras };
    },
    run,
  };
}

function removalHarness(
  ps: string,
  exists: (name: string) => boolean,
  removals: string[],
  onBase?: (argv: readonly string[]) => void,
): Commands {
  return commands((request: CommandRequest): Promise<CommandResult> => {
    if (request.argv[0] === "ps") return Promise.resolve(commandResult(ps));
    if (request.argv[0] === "rm") {
      removals.push(String(request.argv.at(-1)));
      return Promise.resolve(commandResult());
    }
    if (request.argv[0] === "container" && request.argv[1] === "exists") {
      return Promise.resolve(commandResult("", { code: exists(String(request.argv[2])) ? 0 : 1 }));
    }
    if (request.argv[0] === "volume") return Promise.resolve(commandResult());
    return Promise.reject(new Error(`unexpected argv ${request.argv.join(" ")}`));
  }, onBase);
}

// Kills: reclaiming a fetch unit whose lease unit is still listed live.
test("sweep only removes fetch units whose lease unit is missing", async (): Promise<void> => {
  const removals: string[] = [];
  const failure = await sweepDependencyFetchContainers(
    removalHarness(
      "cell-live\ncell.fetch-orphan\ncell.fetch-live\n",
      (unit: string): boolean => unit === "cell.fetch-live",
      removals,
    ),
  ).then(
    (): undefined => undefined,
    (error: unknown): unknown => error,
  );
  expect(removals).toEqual(["cell.fetch-orphan"]);
  expect(failure).toBeUndefined();
});

// Kills: throwing on the first unproven fetch unit before attempting a later orphan.
test("sweep attempts every orphan and reports the failures together", async (): Promise<void> => {
  const removals: string[] = [];
  const failure = await sweepDependencyFetchContainers(
    removalHarness(
      "cell.fetch-blocked\ncell.fetch-removable\n",
      (unit: string): boolean => unit === "cell.fetch-blocked",
      removals,
    ),
  ).then(
    (): undefined => undefined,
    (error: unknown): unknown => error,
  );
  expect(removals).toEqual(["cell.fetch-blocked", "cell.fetch-removable"]);
  expect(failure).toBeInstanceOf(AggregateError);
});

// Kills: applying the backend reclaim's lease-orphan filter to startup cleanup of a dead fill.
test("startup sweep removes an interrupted fetch beside its lease unit", async (): Promise<void> => {
  const fixture = await fake({ names: `${name}\ncell-${leaseId}\n` });
  try {
    await fixture.unit.ready(fixture.lease);
    expect(fixture.calls.map((request: CommandRequest) => request.argv[0])).toEqual([
      "ps",
      "rm",
      "container",
    ]);
  } finally {
    await fixture.clean();
  }
});

// Kills: removing a fetch container after registration is re-created between listing and removal.
test("sweep does not remove a fetch registered after the live listing", async (): Promise<void> => {
  const fixture = await fake();
  const removals: string[] = [];
  let registered = false;
  try {
    const commandsWithRegistration = removalHarness(
      `${name}\n`,
      (): boolean => false,
      removals,
      (argv: readonly string[]): void => {
        if (argv[0] === "rm" && argv.at(-1) === name && !registered) {
          fixture.realLease.beginFetch(leaseId);
          registered = true;
        }
      },
    );
    await sweepDependencyFetchContainers(
      commandsWithRegistration,
      fixture.realLease.fetchRegistered,
    );
    expect(registered).toBe(true);
    expect(removals).toEqual([]);
  } finally {
    if (fixture.realLease.fetchRegistered(leaseId)) await fixture.realLease.endFetch(leaseId);
    await fixture.clean();
  }
});
