import { expect, test } from "bun:test";

import { type CommandResult, FETCH_DRIVER_SCRATCH_UNPROVEN, type FetchLease } from "#linux-backend";

import { fake, leaseId, name, request } from "./fetch-unit-fixture.js";

function commandResult(patch: Partial<CommandResult> = {}): CommandResult {
  return {
    code: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...patch,
  };
}

async function failureOf(work: Promise<unknown>): Promise<unknown> {
  return await work.then(
    (): undefined => undefined,
    (error: unknown): unknown => error,
  );
}

interface UnprovenRemoval {
  readonly exit: { readonly resolve: (code: number) => void };
  readonly fixture: Awaited<ReturnType<typeof fake>>;
  readonly removals: () => number;
}

// An earlier removal of the unit name whose child exit is never observed until released.
async function unprovenRemoval(): Promise<UnprovenRemoval> {
  const exit = Promise.withResolvers<number>();
  let removals = 0;
  const fixture = await fake({
    removalWaitMs: 5_000,
    runRemove: (command): Promise<CommandResult> => {
      removals += 1;
      if (removals !== 1) return Promise.resolve(commandResult());
      command.trackExit?.(exit.promise, 1);
      return Promise.resolve(commandResult({ code: 124, timedOut: true }));
    },
  });
  expect(await fixture.realLease.removeOrphanFetchUnit(name)).toBe("unproven");
  expect(removals).toBe(1);
  return { exit, fixture, removals: (): number => removals };
}

// Kills: a fetch that waited for the reservation of an earlier removal resuming against a
// re-created lease of the same id, where it would register, create and remove the successor's unit.
test("a fetch for a released lease neither starts nor removes while an earlier removal is unproven", async (): Promise<void> => {
  const { exit, fixture, removals } = await unprovenRemoval();
  let current = true;
  let stale: Promise<unknown> | undefined;
  let successor: Promise<unknown> | undefined;
  try {
    stale = fixture.unit.fetch(request, fixture.realLease, () => current);
    await Bun.sleep(50);
    // The lease is released and a same-id lease is created while the stale fetch waits.
    current = false;
    successor = fixture.unit.fetch(request, fixture.realLease);
    await Bun.sleep(100);
    expect(removals()).toBe(1);
    expect(fixture.calls.map(({ argv }) => argv[0])).toEqual(["rm"]);
    expect(fixture.volumes).toEqual([]);
    expect(fixture.realLease.fetchRegistered(leaseId)).toBe(false);

    exit.resolve(0);
    expect(await stale).toMatchObject({ ok: false, reason: "aborted" });
    expect(await successor).toEqual({ ok: true });
    // Only the successor ran: one removal before its create and one after its stop.
    expect(removals()).toBe(3);
    expect(fixture.calls.filter(({ argv }) => argv[0] === "create")).toHaveLength(1);
    expect(fixture.retired).toEqual([]);
  } finally {
    exit.resolve(0);
    await Promise.allSettled([stale, successor]);
    if (fixture.realLease.fetchRegistered(leaseId))
      await fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await fixture.clean();
  }
});

// Kills: a removal that outlived its lease removing the unit name of the same-id successor.
test("a stale fetch removal waiting on an earlier removal removes nothing", async (): Promise<void> => {
  const { exit, fixture, removals } = await unprovenRemoval();
  let current = true;
  let stale: Promise<void> | undefined;
  try {
    stale = fixture.realLease.removeFetchUnit(leaseId, () => current);
    await Bun.sleep(50);
    current = false;
    exit.resolve(0);
    expect(String(await failureOf(stale))).toContain("isolation lease is closed");
    expect(removals()).toBe(1);
    expect(fixture.realLease.fetchRegistered(leaseId)).toBe(false);
    // The reservation was released, not leaked, so the successor can proceed.
    await fixture.realLease.beginFetch(leaseId);
    await fixture.realLease.endFetch(leaseId);
  } finally {
    exit.resolve(0);
    await Promise.allSettled([stale]);
    if (fixture.realLease.fetchRegistered(leaseId))
      await fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await fixture.clean();
  }
});

// Kills: a removal by a caller that is no longer current waiting on, and then claiming, the unit
// name that a successor owns.
test("a removal by a superseded caller is refused before it waits on an earlier removal", async (): Promise<void> => {
  const { exit, fixture, removals } = await unprovenRemoval();
  try {
    const stale = failureOf(fixture.realLease.removeFetchUnit(leaseId, () => false)).then(String);
    const waiting = Bun.sleep(500).then(() => "still waiting on the earlier removal");
    expect(await Promise.race([stale, waiting])).toBe("Error: isolation lease is closed");
    expect(removals()).toBe(1);
  } finally {
    exit.resolve(0);
    await fixture.clean();
  }
});

// Kills: dispatching a removal after its generation or registration changes during claim acquisition.
test.each(["generation", "registration"] as const)(
  "a removal claim cannot outlive its %s",
  async (changed): Promise<void> => {
    const fixture = await fake();
    const { realLease } = fixture;
    let current = true;
    try {
      await realLease.beginFetch(leaseId);
      const ending = changed === "registration" ? realLease.endFetch(leaseId) : undefined;
      const stale = failureOf(realLease.removeFetchUnit(leaseId, () => current));
      if (changed === "generation") current = false;
      await ending;
      expect(String(await stale)).toContain("isolation lease is closed");
      expect(fixture.calls.map(({ argv }) => argv[0])).toEqual(ending ? ["rm", "container"] : []);
      expect(realLease.isRetired(leaseId)).toBe(false);
      if (realLease.fetchRegistered(leaseId)) await realLease.endFetch(leaseId);
      await realLease.beginFetch(leaseId);
      await realLease.endFetch(leaseId);
    } finally {
      await fixture.clean();
    }
  },
);

// Kills: inspecting by name after a generation change, or accepting an inspect result across it.
test.each(["start", "inspect"] as const)(
  "a late %s settles a stale fetch as closed",
  async (phase): Promise<void> => {
    const entered = Promise.withResolvers<undefined>();
    const settle = Promise.withResolvers<undefined>();
    const hold = (): Promise<void> => {
      entered.resolve(undefined);
      return settle.promise;
    };
    const fixture = await fake({
      state: { ExitCode: FETCH_DRIVER_SCRATCH_UNPROVEN },
      onStart: async (): Promise<Partial<CommandResult>> => {
        if (phase === "start") await hold();
        return {};
      },
      onInspect: async (): Promise<void> => {
        if (phase === "inspect") await hold();
      },
    });
    const { realLease, unit } = fixture;
    let current = true;
    const stale = unit.fetch(request, realLease, () => current).catch(String);
    try {
      await entered.promise;
      await realLease.endFetch(leaseId);
      current = false;
      await realLease.beginFetch(leaseId);
      settle.resolve(undefined);
      expect(await stale).toEqual({
        ok: false,
        reason: "aborted",
        detail: "Dependency fetch stopped because the lease closed",
      });
      expect(fixture.calls.filter(({ argv }) => argv[0] === "inspect")).toHaveLength(
        phase === "inspect" ? 1 : 0,
      );
      expect(realLease.fetchRegistered(leaseId)).toBe(true);
      expect(realLease.isRetired(leaseId)).toBe(false);
      await realLease.endFetch(leaseId);
    } finally {
      settle.resolve(undefined);
      await stale;
      await fixture.clean();
    }
  },
);

// Kills: removing the fetch unit by name for a fetch whose lease closed while its control files were
// written, ahead of the removal the fetch's own end makes.
test("a fetch whose lease closes after it begins removes nothing before it ends", async (): Promise<void> => {
  const fixture = await fake();
  const lease: FetchLease = {
    ...fixture.lease,
    beginFetch: async (id): Promise<string> => {
      const begun = await fixture.lease.beginFetch(id);
      fixture.scenarios.open = false;
      return begun;
    },
  };
  try {
    expect(await fixture.unit.fetch(request, lease)).toMatchObject({
      ok: false,
      reason: "aborted",
    });
    expect(fixture.lifecycle).toEqual(["begin", "end", "rm"]);
    expect(fixture.calls.map(({ argv }) => argv[0])).toEqual(["rm"]);
  } finally {
    await fixture.clean();
  }
});

// Kills: creating the fetch container after the lease closed during its scratch volume create.
test("a fetch whose lease closes during the volume create never creates its container", async (): Promise<void> => {
  let open = true;
  const fixture = await fake({
    onVolume: (): Partial<CommandResult> => {
      open = false;
      return {};
    },
  });
  const lease: FetchLease = { ...fixture.lease, fetchOpen: (): boolean => open };
  try {
    expect(await fixture.unit.fetch(request, lease)).toMatchObject({
      ok: false,
      reason: "aborted",
    });
    expect(fixture.volumes.length).toBeGreaterThan(0);
    expect(fixture.calls.map(({ argv }) => argv[0])).not.toContain("create");
  } finally {
    await fixture.clean();
  }
});
