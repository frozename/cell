import { expect, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  type OrphanFetchRemoval,
  removeDependencyFetchContainer,
  sweepDependencyFetchContainers,
} from "#linux-backend";

import { fake, leaseId, name, request } from "./fetch-unit-fixture.js";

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

function directRemoval(runner: Commands): OrphanFetchRemoval {
  return async (unit: string) =>
    (await removeDependencyFetchContainer(runner, unit)) ? "removed" : "unproven";
}

function removalHarness(
  ps: string | (() => string),
  exists: (name: string) => boolean,
  removals: string[],
  onBase?: (argv: readonly string[]) => void,
): Commands {
  return commands((request: CommandRequest): Promise<CommandResult> => {
    if (request.argv[0] === "ps")
      return Promise.resolve(commandResult(typeof ps === "function" ? ps() : ps));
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

function aggregate(failure: unknown): {
  readonly outer: string;
  readonly causes: readonly unknown[];
} {
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw new Error("missing aggregate failure");
  const causes: readonly unknown[] = failure.errors;
  return { outer: failure.message, causes };
}

async function failureOf(work: Promise<unknown>): Promise<unknown> {
  return await work.then(
    (): undefined => undefined,
    (error: unknown): unknown => error,
  );
}

type Fixture = Awaited<ReturnType<typeof fake>>;

interface GatedOrphan {
  readonly fixture: Fixture;
  readonly removalEntered: Promise<void>;
  readonly volumeEntered: Promise<void>;
  readonly releaseRemoval: () => void;
  readonly releaseVolume: () => void;
}

async function gatedOrphan(names?: string): Promise<GatedOrphan> {
  const removalEntered = Promise.withResolvers<undefined>();
  const removalRelease = Promise.withResolvers<undefined>();
  const volumeEntered = Promise.withResolvers<undefined>();
  const volumeRelease = Promise.withResolvers<undefined>();
  let removals = 0;
  let removalReleased = false;
  let orphanVolume = false;
  const fixture = await fake({
    ...(names === undefined ? {} : { names }),
    onRemove: async (): Promise<Partial<CommandResult>> => {
      removals += 1;
      if (removals !== 1) return {};
      removalEntered.resolve(undefined);
      await removalRelease.promise;
      removalReleased = true;
      return {};
    },
    onVolume: async (argv): Promise<Partial<CommandResult>> => {
      if (argv[1] !== "remove" || !removalReleased || orphanVolume) return {};
      orphanVolume = true;
      volumeEntered.resolve(undefined);
      await volumeRelease.promise;
      return {};
    },
  });
  return {
    fixture,
    removalEntered: removalEntered.promise,
    volumeEntered: volumeEntered.promise,
    releaseRemoval: (): void => {
      removalRelease.resolve(undefined);
    },
    releaseVolume: (): void => {
      volumeRelease.resolve(undefined);
    },
  };
}

async function expectFillNotCreated(fixture: Fixture): Promise<void> {
  await Bun.sleep(100);
  expect(fixture.calls.some(({ argv }) => argv[0] === "create")).toBe(false);
  expect(fixture.volumes.some((argv) => argv[1] === "create")).toBe(false);
}

async function finishGatedOrphan(gated: GatedOrphan): Promise<void> {
  gated.releaseRemoval();
  await gated.volumeEntered;
  await expectFillNotCreated(gated.fixture);
  gated.releaseVolume();
}

// Kills: reclaiming a fetch unit whose lease unit is still listed live.
test("sweep only removes fetch units whose lease unit is missing", async (): Promise<void> => {
  const removals: string[] = [];
  const runner = removalHarness(
    "cell-live\ncell.fetch-orphan\ncell.fetch-live\n",
    (unit: string): boolean => unit === "cell.fetch-live",
    removals,
  );
  const failure = await sweepDependencyFetchContainers(runner, directRemoval(runner)).then(
    (): undefined => undefined,
    (error: unknown): unknown => error,
  );
  expect(removals).toEqual(["cell.fetch-orphan"]);
  expect(aggregate(failure).causes.map(String)).toEqual([
    "Error: Orphan dependency fetch removal skipped before dispatch: cell.fetch-live",
  ]);
});

// Kills: throwing on the first unproven fetch unit before attempting a later orphan.
test("sweep attempts every orphan and reports the failures together", async (): Promise<void> => {
  const removals: string[] = [];
  const runner = removalHarness(
    "cell.fetch-blocked\ncell.fetch-removable\n",
    (unit: string): boolean => unit === "cell.fetch-blocked",
    removals,
  );
  const failure = await sweepDependencyFetchContainers(runner, directRemoval(runner)).then(
    (): undefined => undefined,
    (error: unknown): unknown => error,
  );
  expect(removals).toEqual(["cell.fetch-blocked", "cell.fetch-removable"]);
  const reported = aggregate(failure);
  expect(reported.outer).toBe("Orphan dependency fetch removal could not be proven");
  expect(reported.causes.map(String)).toEqual([
    "Error: Orphan dependency fetch removal could not be proven: cell.fetch-blocked",
  ]);
});

// Kills: counting a lease-shielded fetch unit as reclaimed instead of retrying once the lease is gone.
test("sweep keeps a lease-shielded fetch unit for a later reclaim", async (): Promise<void> => {
  let listed = "cell-live\ncell.fetch-live\n";
  const removals: string[] = [];
  const runner = removalHarness(
    () => listed,
    (): boolean => false,
    removals,
  );
  const first = aggregate(
    await failureOf(sweepDependencyFetchContainers(runner, directRemoval(runner))),
  );
  expect(removals).toEqual([]);
  expect(first.outer).toBe("Orphan dependency fetch removal could not be proven");
  expect(first.causes.map(String)).toEqual([
    "Error: Orphan dependency fetch removal skipped before dispatch: cell.fetch-live",
  ]);

  listed = "cell.fetch-live\n";
  await sweepDependencyFetchContainers(runner, directRemoval(runner));
  expect(removals).toEqual(["cell.fetch-live"]);
});

// Kills: putting a raw callback exception, with its paths or credentials, into the aggregate causes.
test("sweep sanitizes removal callback exceptions and keeps the legacy outer message", async (): Promise<void> => {
  const fixture = await fake({ names: `${name}\n` });
  const secret = "fixture-sensitive-value";
  const raw = new Error(`removal failed with ${secret}`);
  try {
    const lease = {
      ...fixture.lease,
      removeOrphanFetchUnit: (): Promise<never> => Promise.reject(raw),
    };
    const reported = aggregate(await failureOf(fixture.unit.ready(lease)));
    expect(reported.outer).toBe("Orphan dependency fetch removal could not be proven");
    expect(reported.causes).toHaveLength(1);
    expect(reported.causes[0]).not.toBe(raw);
    expect(String(reported.causes[0])).toBe(
      `Error: Orphan dependency fetch removal could not be proven: ${name}`,
    );
    expect(String(reported.causes[0])).not.toContain(secret);
  } finally {
    await fixture.clean();
  }
});

// Kills: a regression in the preserved startup behavior: applying the backend reclaim's lease-orphan filter to cleanup of a dead fill.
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
  try {
    const listed = removalHarness(`${name}\n`, (): boolean => false, removals);
    const commandsWithRegistration: Commands = {
      ...listed,
      run: async (command: CommandRequest): Promise<CommandResult> => {
        const result = await listed.run(command);
        if (command.argv[0] === "ps") await fixture.realLease.beginFetch(leaseId);
        return result;
      },
    };
    await sweepDependencyFetchContainers(commandsWithRegistration, (unit) =>
      fixture.realLease.removeOrphanFetchUnit(unit),
    );
    expect(fixture.realLease.fetchRegistered(leaseId)).toBe(true);
    expect(removals).toEqual([]);
  } finally {
    if (fixture.realLease.fetchRegistered(leaseId)) await fixture.realLease.endFetch(leaseId);
    await fixture.clean();
  }
});

// Kills: dispatching a second removal while the lease's removal reservation is held, or treating
// that skipped removal as a completed reclaim.
test("sweep reports a reservation-held orphan as skipped before dispatch", async (): Promise<void> => {
  const gated = await gatedOrphan(`${name}\n`);
  const removing = gated.fixture.realLease.removeOrphanFetchUnit(name);
  try {
    await gated.removalEntered;
    const sweeping = sweepDependencyFetchContainers(gated.fixture.commands, (unit) =>
      gated.fixture.realLease.removeOrphanFetchUnit(unit),
    );
    const reported = aggregate(await failureOf(sweeping));
    expect(reported.outer).toBe("Orphan dependency fetch removal could not be proven");
    expect(reported.causes.map(String)).toEqual([
      `Error: Orphan dependency fetch removal skipped before dispatch: ${name}`,
    ]);
    expect(
      gated.fixture.calls.filter(({ argv }) => argv[0] === "rm").map(({ argv }) => argv.at(-1)),
    ).toEqual([name]);
    gated.releaseRemoval();
    await gated.volumeEntered;
    gated.releaseVolume();
    expect(await removing).toBe("removed");
  } finally {
    gated.releaseRemoval();
    gated.releaseVolume();
    await removing.catch(() => undefined);
    await gated.fixture.clean();
  }
});

// Kills: releasing the backend sweep's per-lease removal reservation when podman rm is dispatched
// rather than after absence and tmpfs cleanup.
test("a fill waits for an already-dispatched backend sweep removal", async (): Promise<void> => {
  const gated = await gatedOrphan(`${name}\n`);
  const sweeping = sweepDependencyFetchContainers(gated.fixture.commands, (unit) =>
    gated.fixture.realLease.removeOrphanFetchUnit(unit),
  );
  let filling: ReturnType<typeof gated.fixture.unit.fetch> | undefined;
  try {
    await gated.removalEntered;
    filling = gated.fixture.unit.fetch(request, gated.fixture.realLease);
    await expectFillNotCreated(gated.fixture);
    await finishGatedOrphan(gated);
    await sweeping;
    expect(await filling).toEqual({ ok: true });
  } finally {
    gated.releaseRemoval();
    gated.releaseVolume();
    await sweeping.catch(() => undefined);
    if (filling !== undefined) await filling.catch(() => undefined);
    if (gated.fixture.realLease.fetchRegistered(leaseId))
      await gated.fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await gated.fixture.clean();
  }
});

// Kills: covering only the backend sweep with the reservation while the lifecycle's unregistered
// orphan branch can still remove underneath a new fill.
test("a fill waits for lifecycle orphan removal cleanup", async (): Promise<void> => {
  const gated = await gatedOrphan();
  const removing = gated.fixture.realLease.removeOrphanFetchUnit(name);
  let filling: ReturnType<typeof gated.fixture.unit.fetch> | undefined;
  try {
    await gated.removalEntered;
    filling = gated.fixture.unit.fetch(request, gated.fixture.realLease);
    await expectFillNotCreated(gated.fixture);
    await finishGatedOrphan(gated);
    expect(await removing).toBe("removed");
    expect(await filling).toEqual({ ok: true });
  } finally {
    gated.releaseRemoval();
    gated.releaseVolume();
    await removing.catch(() => undefined);
    if (filling !== undefined) await filling.catch(() => undefined);
    if (gated.fixture.realLease.fetchRegistered(leaseId))
      await gated.fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await gated.fixture.clean();
  }
});
