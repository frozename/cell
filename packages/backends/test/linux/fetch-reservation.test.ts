import { expect, test } from "bun:test";

import type { CommandRequest, CommandResult } from "#linux-backend";
import { InvocationBoundary } from "#linux-invocation-boundary";

import { fake, leaseId, name, request } from "./fetch-unit-fixture.js";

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

async function failureOf(work: Promise<unknown>): Promise<unknown> {
  return await work.then(
    (): undefined => undefined,
    (error: unknown): unknown => error,
  );
}

async function raceCleanup(work: Promise<string>): Promise<string> {
  return await Promise.race([work, Bun.sleep(150).then((): string => "pending")]);
}

// Kills: discarding a rollback volume removal's exit promise, so a replacement fill can reuse the
// volume name while the earlier removal child can still delete it.
test("a replacement fill waits for rollback volume removal exit", async (): Promise<void> => {
  const rollbackExit = Promise.withResolvers<number>();
  let homeCreates = 0;
  let rollbackArmed = true;
  const fixture = await fake({
    runVolume: (command): Promise<CommandResult> => {
      if (command.argv[1] === "create" && command.argv.at(-1) === `${name}-home`) {
        homeCreates += 1;
        if (homeCreates === 1)
          return Promise.resolve(
            commandResult("", { code: 125, stderr: new TextEncoder().encode("create failed") }),
          );
      }
      if (
        rollbackArmed &&
        command.argv[1] === "remove" &&
        command.argv.length === 3 &&
        command.argv[2] === `${name}-tmp`
      ) {
        rollbackArmed = false;
        command.trackExit?.(rollbackExit.promise, 1);
        return Promise.resolve(commandResult("", { code: 124, timedOut: true }));
      }
      return Promise.resolve(commandResult());
    },
  });
  let filling: Promise<unknown> | undefined;
  try {
    const first = await fixture.unit.fetch(request, fixture.realLease);
    expect(first).toMatchObject({ ok: false, reason: "unavailable" });
    expect(fixture.realLease.fetchRegistered(leaseId)).toBe(false);
    const removals = (): number => fixture.calls.filter(({ argv }) => argv[0] === "rm").length;
    expect(removals()).toBe(2);

    filling = fixture.unit.fetch(request, fixture.realLease);
    await Bun.sleep(100);
    expect(removals()).toBe(2);
    rollbackExit.resolve(0);
    expect(await filling).toEqual({ ok: true });
    expect(removals()).toBe(4);
  } finally {
    rollbackExit.resolve(0);
    if (filling !== undefined) await filling.catch(() => undefined);
    if (fixture.realLease.fetchRegistered(leaseId))
      await fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await fixture.clean();
  }
});

// Kills: treating a tracked stale-volume removal timeout as an untracked container create timeout.
test("a replacement fill waits for stale volume removal exit", async (): Promise<void> => {
  const staleExit = Promise.withResolvers<number>();
  let tmpCreates = 0;
  let staleRemovalArmed = true;
  const fixture = await fake({
    runVolume: (command): Promise<CommandResult> => {
      if (command.argv[1] === "create" && command.argv.at(-1) === `${name}-tmp`) {
        tmpCreates += 1;
        if (tmpCreates === 1)
          return Promise.resolve(
            commandResult("", {
              code: 125,
              stderr: new TextEncoder().encode("volume already exists"),
            }),
          );
      }
      if (
        staleRemovalArmed &&
        command.argv[1] === "remove" &&
        command.argv.length === 3 &&
        command.argv[2] === `${name}-tmp`
      ) {
        staleRemovalArmed = false;
        command.trackExit?.(staleExit.promise, 1);
        return Promise.resolve(commandResult("", { code: 124, timedOut: true }));
      }
      return Promise.resolve(commandResult());
    },
  });
  let filling: Promise<unknown> | undefined;
  try {
    const first = await fixture.unit.fetch(request, fixture.realLease).then(
      (outcome): unknown => outcome,
      (error: unknown): unknown => error,
    );
    expect(first).toMatchObject({ ok: false, reason: "unavailable" });
    expect(fixture.realLease.fetchRegistered(leaseId)).toBe(false);
    expect(fixture.calls.some(({ argv }) => argv[0] === "create")).toBe(false);
    const removals = (): number => fixture.calls.filter(({ argv }) => argv[0] === "rm").length;
    expect(removals()).toBe(2);

    filling = fixture.unit.fetch(request, fixture.realLease);
    await Bun.sleep(100);
    expect(removals()).toBe(2);
    staleExit.resolve(0);
    expect(await filling).toEqual({ ok: true });
    expect(removals()).toBe(4);
  } finally {
    staleExit.resolve(0);
    if (filling !== undefined) await filling.catch(() => undefined);
    if (fixture.realLease.fetchRegistered(leaseId))
      await fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await fixture.clean();
  }
});

// Kills: treating an untracked volume-create timeout as tracked merely because no container
// create ran.
test("a volume create timeout keeps cleanup blocked before dispatch", async (): Promise<void> => {
  let createArmed = true;
  const fixture = await fake({
    runVolume: (command): Promise<CommandResult> => {
      if (createArmed && command.argv[1] === "create" && command.argv.at(-1) === `${name}-tmp`) {
        createArmed = false;
        return Promise.resolve(commandResult("", { code: 124, timedOut: true }));
      }
      return Promise.resolve(commandResult());
    },
  });
  try {
    const failure = await failureOf(fixture.unit.fetch(request, fixture.realLease));
    expect(String(failure)).toContain(
      "slot must be retired: fetch unit removal could not be proven",
    );
    expect(fixture.realLease.fetchRegistered(leaseId)).toBe(true);
    expect(fixture.calls.some(({ argv }) => argv[0] === "create")).toBe(false);
    const removals = (): number => fixture.calls.filter(({ argv }) => argv[0] === "rm").length;
    expect(removals()).toBe(1);
    expect(await fixture.realLease.removeOrphanFetchUnit(name)).toBe("skipped");
    expect(removals()).toBe(1);
  } finally {
    if (fixture.realLease.fetchRegistered(leaseId))
      await fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await fixture.clean();
  }
});

// Kills: an endFetch retry waiting indefinitely behind an earlier removal child, or dropping the
// reservation when the wait bound expires.
test("a cleanup retry is bounded without releasing the removal reservation", async (): Promise<void> => {
  const removalExit = Promise.withResolvers<number>();
  let removals = 0;
  const fixture = await fake({
    removalWaitMs: 25,
    runRemove: (command): Promise<CommandResult> => {
      removals += 1;
      if (removals !== 1) return Promise.resolve(commandResult());
      command.trackExit?.(removalExit.promise, 1);
      return Promise.resolve(commandResult("", { code: 124, timedOut: true }));
    },
  });
  let retry: Promise<void> | undefined;
  try {
    await fixture.realLease.beginFetch(leaseId);
    await fixture.realLease.createFetchUnit(leaseId, () => Promise.resolve(commandResult()));
    const first = await failureOf(fixture.realLease.endFetch(leaseId, () => Promise.resolve()));
    expect(String(first)).toContain("fetch unit removal could not be proven");

    retry = fixture.realLease.endFetch(leaseId);
    const outcome = await raceCleanup(
      retry.then(
        (): string => "settled",
        (error: unknown): string => String(error),
      ),
    );
    expect(outcome).toContain("dependency fetch unit cleanup is still in progress");
    expect(removals).toBe(1);

    removalExit.resolve(0);
    await Bun.sleep(0);
    await fixture.realLease.endFetch(leaseId);
    expect(removals).toBe(2);
    expect(fixture.realLease.fetchRegistered(leaseId)).toBe(false);
  } finally {
    removalExit.resolve(0);
    if (retry !== undefined) await retry.catch(() => undefined);
    if (fixture.realLease.fetchRegistered(leaseId))
      await fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await fixture.clean();
  }
});

// Kills: carrying dispatch state from an earlier attempt into a retry that never reaches Podman.
test("a retry blocked behind an earlier removal reports skipped", async (): Promise<void> => {
  const removalExit = Promise.withResolvers<number>();
  let removals = 0;
  const fixture = await fake({
    removalWaitMs: 25,
    runRemove: (command): Promise<CommandResult> => {
      removals += 1;
      if (removals !== 1) return Promise.resolve(commandResult());
      command.trackExit?.(removalExit.promise, 1);
      return Promise.resolve(commandResult("", { code: 124, timedOut: true }));
    },
  });
  let retry: ReturnType<typeof fixture.realLease.removeOrphanFetchUnit> | undefined;
  try {
    await fixture.realLease.beginFetch(leaseId);
    await fixture.realLease.createFetchUnit(leaseId, () => Promise.resolve(commandResult()));
    const first = await failureOf(fixture.realLease.endFetch(leaseId, () => Promise.resolve()));
    expect(String(first)).toContain("fetch unit removal could not be proven");

    retry = fixture.realLease.removeOrphanFetchUnit(name);
    const outcome = await Promise.race([retry, Bun.sleep(150).then((): "pending" => "pending")]);
    expect(outcome).toBe("skipped");
    expect(removals).toBe(1);

    removalExit.resolve(0);
    await Bun.sleep(0);
    await fixture.realLease.endFetch(leaseId);
    expect(removals).toBe(2);
  } finally {
    removalExit.resolve(0);
    if (retry !== undefined) await retry.catch(() => undefined);
    if (fixture.realLease.fetchRegistered(leaseId))
      await fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await fixture.clean();
  }
});

// Kills: losing unresolved uncertainty from an earlier removal when a retry never dispatches.
test("a blocked retry reports the earlier removal uncertainty as unproven", async (): Promise<void> => {
  const removalExit = Promise.withResolvers<number>();
  let removals = 0;
  const fixture = await fake({
    removalWaitMs: 25,
    runRemove: (command): Promise<CommandResult> => {
      removals += 1;
      if (removals !== 1) return Promise.resolve(commandResult());
      command.trackExit?.(removalExit.promise, 1);
      queueMicrotask(() => {
        removalExit.reject(new Error("removal exit proof failed"));
      });
      return Promise.resolve(commandResult("", { code: 124, timedOut: true }));
    },
  });
  try {
    await fixture.realLease.beginFetch(leaseId);
    await fixture.realLease.createFetchUnit(leaseId, () => Promise.resolve(commandResult()));
    const first = await failureOf(fixture.realLease.endFetch(leaseId, () => Promise.resolve()));
    expect(String(first)).toContain("fetch unit removal could not be proven");
    expect(await fixture.realLease.removeOrphanFetchUnit(name)).toBe("unproven");
    expect(removals).toBe(1);
  } finally {
    if (fixture.realLease.fetchRegistered(leaseId))
      await fixture.realLease.endFetch(leaseId).catch(() => undefined);
    await fixture.clean();
  }
});

// Kills: waiting for fetch cleanup before fencing invocation writers during release.
test("release fences invocations before waiting for a reserved fetch unit", async (): Promise<void> => {
  const writer = Promise.withResolvers<undefined>();
  const removalExit = Promise.withResolvers<number>();
  const workspaceCancelled = Promise.withResolvers<undefined>();
  const cancellation = new AbortController();
  let removals = 0;
  const fixture = await fake({
    removalWaitMs: 25,
    runRemove: (command): Promise<CommandResult> => {
      removals += 1;
      if (removals !== 1) return Promise.resolve(commandResult());
      command.trackExit?.(removalExit.promise, 1);
      return Promise.resolve(commandResult("", { code: 124, timedOut: true }));
    },
    releaseControls: {
      invocationBoundary: new InvocationBoundary({
        base: (argv): CommandRequest => ({ argv, env: {} }),
        run: (): Promise<CommandResult> => Promise.resolve(commandResult()),
      }),
      invocations: new Map([
        [
          leaseId,
          new Map([
            [
              "exec",
              {
                generation: Symbol(),
                kind: "terminal",
                wasLaunched: true,
                state: "launched",
                placement: {
                  leafName: "invoke-test",
                  verified: false,
                  cancellation,
                  finished: writer.promise,
                },
              },
            ],
          ]),
        ],
      ]),
      cancelWorkspaceBatch: (): Promise<void> => {
        workspaceCancelled.resolve(undefined);
        return Promise.resolve();
      },
    },
  });
  let release: Promise<string> | undefined;
  try {
    await fixture.realLease.beginFetch(leaseId);
    expect(String(await failureOf(fixture.realLease.removeFetchUnit(leaseId)))).toContain(
      "fetch unit removal could not be proven",
    );
    release = failureOf(fixture.realLease.release(leaseId)).then(String);
    await workspaceCancelled.promise;
    expect(cancellation.signal.aborted).toBe(true);
    expect(await raceCleanup(release)).toBe("pending");
    writer.resolve(undefined);
    expect(await release).toContain("dependency fetch unit cleanup is still in progress");
    expect(fixture.realLease.fetchRegistered(leaseId)).toBe(true);
    expect(await fixture.realLease.removeOrphanFetchUnit(name)).toBe("owned");
    expect(removals).toBe(1);
    removalExit.resolve(0);
    await fixture.realLease.release(leaseId);
    expect(removals).toBe(3);
  } finally {
    writer.resolve(undefined);
    removalExit.resolve(0);
    await release;
    await fixture.clean();
  }
});
