import { systemClock } from "@cell/executor";
import { expect, spyOn, test } from "bun:test";

import { InvocationBoundary, placementBudgetFromEnv } from "#linux-invocation-boundary";
import { InvocationCgroup } from "#linux-invocation-cgroup";

import { type CommandResult, commandResult, containerId } from "./invocation-cgroup-fixture.js";

type Placement = Parameters<InvocationBoundary["stop"]>[0];
type Entry = Parameters<InvocationBoundary["fence"]>[0] extends Iterable<infer T> ? T : never;
type Leaf = NonNullable<Placement["leaf"]>;
type Unit = Leaf["unitCgroup"];
type Root = NonNullable<Awaited<ReturnType<InvocationCgroup["findExecRoot"]>>>;

const unitCgroup: Unit = { path: "/sys/fs/cgroup/unit", containerId };
const root: Root = { pid: 4242, startTime: "77" };

/** Records every cgroup operation the boundary asks for and answers as each test sets it up. */
class FakeCgroups extends InvocationCgroup {
  readonly calls = { find: 0, kill: 0, place: 0, ptrace: 0, reclaim: 0, resolve: 0 };
  readonly removed: Leaf[] = [];
  /** Whether each placement write, in the order they started, was told to delegate the unit. */
  readonly delegated: boolean[] = [];
  readonly stoppedUnits: Unit[] = [];
  /** Answers each exec root search in turn; the last answer repeats. */
  roots: (Root | undefined)[] = [root];
  onFind: (call: number) => void = () => undefined;
  onPlace: () => Promise<void> = () => Promise.resolve();
  /** The write deadline the boundary handed the last placement. */
  writeDeadline: number | undefined;
  ptrace: () => Promise<void> = () => Promise.resolve();
  killResult: "proven" | "unproven" = "proven";
  reclaimResult: () => Promise<boolean> = () => Promise.resolve(true);

  constructor() {
    // The delegation tests below are those of a backend that opted in to the leaf's memory peak.
    super({ base: (argv) => ({ argv, env: {} }), memoryPeak: true });
  }

  override resolveUnitCgroup(_pid: number, id: string): Promise<Unit> {
    this.calls.resolve += 1;
    return Promise.resolve({ ...unitCgroup, containerId: id });
  }

  override findExecRoot(): Promise<Root | undefined> {
    const call = this.calls.find;
    this.calls.find += 1;
    this.onFind(call);
    return Promise.resolve(this.roots[Math.min(call, this.roots.length - 1)]);
  }

  override async place(leaf: Parameters<InvocationCgroup["place"]>[0]): Promise<Leaf> {
    this.calls.place += 1;
    this.delegated.push(leaf.memory === "delegate");
    this.writeDeadline = leaf.deadline;
    await this.onPlace();
    return { unitCgroup: leaf.unitCgroup, leafName: leaf.leafName };
  }

  override async requirePtraceScope(): Promise<void> {
    this.calls.ptrace += 1;
    await this.ptrace();
  }

  override killAndProve(): Promise<"proven" | "unproven"> {
    this.calls.kill += 1;
    return Promise.resolve(this.killResult);
  }

  override remove(leaf: Leaf): Promise<void> {
    this.removed.push(leaf);
    return Promise.resolve();
  }

  override async removeIfEmpty(): Promise<boolean> {
    this.calls.reclaim += 1;
    return await this.reclaimResult();
  }

  override removeStoppedUnit(unit: Unit): Promise<void> {
    this.stoppedUnits.push(unit);
    return Promise.resolve();
  }
}

interface Setup {
  readonly boundary: InvocationBoundary;
  readonly cgroups: FakeCgroups;
  readonly inspects: { count: number };
  /** The `podman inspect` answer for the unit's identity. */
  inspect: () => Promise<CommandResult>;
}

function setup(budget?: { readonly discoveryMs: number }): Setup {
  const cgroups = new FakeCgroups();
  const inspects = { count: 0 };
  const state: Setup = {
    cgroups,
    inspects,
    inspect: () => Promise.resolve(identity(`${containerId} 31`)),
    boundary: new InvocationBoundary(
      {
        base: (argv) => ({ argv, env: {} }),
        run: async (): Promise<CommandResult> => {
          inspects.count += 1;
          return await state.inspect();
        },
      },
      cgroups,
      budget,
    ),
  };
  return state;
}

function identity(stdout: string, code = 0): CommandResult {
  return { ...commandResult(code), stdout: new TextEncoder().encode(`${stdout}\n`) };
}

function placement(overrides: Partial<Placement> = {}): Placement {
  return {
    leafName: "inv-leaf",
    cancellation: new AbortController(),
    verified: false,
    ...overrides,
  };
}

const leaf: Leaf = { unitCgroup, leafName: "inv-leaf" };

function placeArgs(
  target: Placement,
  overrides: Partial<Parameters<InvocationBoundary["place"]>[0]> = {},
): Parameters<InvocationBoundary["place"]>[0] {
  return {
    container: "unit",
    placement: target,
    clientPid: 99,
    clientExit: new Promise<number>(() => undefined),
    signal: new AbortController().signal,
    assertCurrent: () => undefined,
    ...overrides,
  };
}

/** The reason a placement failed: the boundary wraps every cause in one public error. */
async function placeFailure(promise: Promise<void>): Promise<string> {
  const error = await promise.then(
    () => new Error("placed"),
    (failure: unknown) => failure,
  );
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error ? cause.message : String(error);
}

async function failure(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return await Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    Bun.sleep(ms).then(() => false),
  ]);
}

/** An invocation the host never gated, such as a whole-unit one. */
function unplaced(): Entry {
  return { generation: Symbol("generation"), kind: "check", wasLaunched: true, state: "exited" };
}

function entry(target: Placement): Entry {
  return {
    generation: Symbol("generation"),
    kind: "terminal",
    placement: target,
    wasLaunched: true,
    state: "exited",
  };
}

// Kills: never marking a successful placement verified, or not recording its leaf.
test("a placement records its leaf and is verified once the write succeeds", async () => {
  const { boundary, cgroups } = setup();
  const target = placement();
  await boundary.place(placeArgs(target));
  expect(target).toMatchObject({ verified: true, leaf });
  expect(target.finished).toBeInstanceOf(Promise);
  expect(cgroups.calls).toMatchObject({ resolve: 1, place: 1 });
});

// Kills: marking a placement verified before its write succeeded.
test("a failed placement write leaves the placement unverified", async () => {
  const { boundary, cgroups } = setup();
  cgroups.onPlace = (): Promise<void> => Promise.reject(new Error("write refused"));
  const target = placement();
  expect(await placeFailure(boundary.place(placeArgs(target)))).toBe("write refused");
  expect(target.verified).toBe(false);
});

// Kills: completing a placement after the lease was superseded during the write.
test("a placement superseded during its write fails", async () => {
  const { boundary, cgroups } = setup();
  const assertCurrent = (): void => {
    if (cgroups.calls.place > 0) throw new Error("lease superseded");
  };
  const target = placement();
  expect(await placeFailure(boundary.place(placeArgs(target, { assertCurrent })))).toBe(
    "lease superseded",
  );
});

// Kills: polling for the exec root of a lease that was superseded during discovery.
test("discovery stops at a superseded lease without placing", async () => {
  const { boundary, cgroups } = setup();
  cgroups.roots = [undefined, root];
  const assertCurrent = (): void => {
    if (cgroups.calls.find > 0) throw new Error("lease superseded");
  };
  expect(await placeFailure(boundary.place(placeArgs(placement(), { assertCurrent })))).toBe(
    "lease superseded",
  );
  expect(cgroups.calls).toMatchObject({ find: 1, place: 0 });
});

// Kills: placing after the lease was superseded as discovery returned.
test("a lease superseded as discovery returns is never placed", async () => {
  const { boundary, cgroups } = setup();
  let superseded = false;
  cgroups.onFind = (): void => {
    superseded = true;
  };
  const assertCurrent = (): void => {
    if (superseded) throw new Error("lease superseded");
  };
  expect(await placeFailure(boundary.place(placeArgs(placement(), { assertCurrent })))).toBe(
    "lease superseded",
  );
  expect(cgroups.calls.place).toBe(0);
});

// Kills: ignoring the placement deadline while polling, which leaves only the timer to stop it.
test("discovery stops at the placement deadline", async () => {
  const { boundary, cgroups } = setup();
  const now = systemClock.now.bind(systemClock);
  let skew = 0;
  const clock = spyOn(systemClock, "now").mockImplementation(() => now() + skew);
  try {
    cgroups.roots = [undefined];
    cgroups.onFind = (): void => {
      skew = 60_000;
    };
    expect(await placeFailure(boundary.place(placeArgs(placement())))).toBe(
      "placement deadline expired",
    );
    expect(cgroups.calls.place).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

// Kills: charging the exec client's start and root discovery to the write budget, so a burst of
// simultaneous invocations on a loaded host fails placement before any write starts.
test("an exec root found after the write budget still gets a full write budget", async () => {
  const { boundary, cgroups } = setup();
  const now = systemClock.now.bind(systemClock);
  let skew = 0;
  const clock = spyOn(systemClock, "now").mockImplementation(() => now() + skew);
  try {
    cgroups.roots = [undefined, root];
    cgroups.onFind = (call): void => {
      if (call === 0) skew = 6_000;
    };
    const target = placement();
    expect(await failure(boundary.place(placeArgs(target)))).toBe("resolved");
    expect(target.verified).toBe(true);
    expect((cgroups.writeDeadline ?? 0) - systemClock.now()).toBeGreaterThan(3_000);
    expect((cgroups.writeDeadline ?? 0) - systemClock.now()).toBeLessThanOrEqual(4_000);
  } finally {
    clock.mockRestore();
  }
});

// Kills: ignoring the configured discovery budget, so discovery runs to the default instead.
test("a configured discovery budget bounds discovery", async () => {
  const { boundary, cgroups } = setup({ discoveryMs: 1_000 });
  const now = systemClock.now.bind(systemClock);
  let skew = 0;
  const clock = spyOn(systemClock, "now").mockImplementation(() => now() + skew);
  try {
    cgroups.roots = [undefined, root];
    cgroups.onFind = (call): void => {
      if (call === 0) skew = 2_000;
    };
    expect(await placeFailure(boundary.place(placeArgs(placement())))).toBe(
      "placement deadline expired",
    );
    expect(cgroups.calls.place).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

// Kills: ignoring the environment, or a default that charges a loaded burst to the write budget.
test("the discovery budget comes from the environment, with a default above the write budget", () => {
  expect(placementBudgetFromEnv({})).toEqual({ discoveryMs: 20_000 });
  expect(placementBudgetFromEnv({ CELL_INVOCATION_DISCOVERY_TIMEOUT_MS: "45000" })).toEqual({
    discoveryMs: 45_000,
  });
  expect(placementBudgetFromEnv({ CELL_INVOCATION_DISCOVERY_TIMEOUT_MS: "1000" })).toEqual({
    discoveryMs: 1_000,
  });
  expect(placementBudgetFromEnv({ CELL_INVOCATION_DISCOVERY_TIMEOUT_MS: "300000" })).toEqual({
    discoveryMs: 300_000,
  });
});

// Kills: accepting an unbounded, fractional, signed or non-numeric discovery budget.
test.each(["999", "300001", "1500.5", "-2000", "+2000", "2e4", "20s", " 2000"])(
  "a discovery budget of %p is refused",
  (value) => {
    expect(() => placementBudgetFromEnv({ CELL_INVOCATION_DISCOVERY_TIMEOUT_MS: value })).toThrow(
      "CELL_INVOCATION_DISCOVERY_TIMEOUT_MS must be an integer from 1000 to 300000",
    );
  },
);

// Kills: a discovery loop that keeps polling after cancellation, a client exit, or without any
// readiness check between polls.
test.each(["cancellation", "client exit"] as const)(
  "discovery stops polling after %s",
  async (cause) => {
    const { boundary, cgroups } = setup();
    const target = placement();
    const exit = Promise.withResolvers<number>();
    cgroups.roots = [undefined];
    cgroups.onFind = (call): void => {
      if (call !== 1) return;
      if (cause === "cancellation") target.cancellation.abort();
      else exit.resolve(0);
    };
    const placing = boundary.place(placeArgs(target, { clientExit: exit.promise }));
    expect(await placeFailure(placing)).toContain("cancelled");
    const polled = cgroups.calls.find;
    await Bun.sleep(400);
    expect(cgroups.calls.find - polled).toBeLessThanOrEqual(1);
    expect(cgroups.calls.place).toBe(0);
  },
);

// Kills: a client exit that does not end discovery, so the boundary places a finished client.
test("a client that exits during discovery is never placed", async () => {
  const { boundary, cgroups } = setup();
  const exit = Promise.withResolvers<number>();
  cgroups.roots = [undefined, undefined, root];
  cgroups.onFind = (call): void => {
    if (call === 0) exit.resolve(0);
  };
  const placing = boundary.place(placeArgs(placement(), { clientExit: exit.promise }));
  expect(await placeFailure(placing)).not.toBe("placed");
  expect(cgroups.calls.place).toBe(0);
});

// Kills: starting discovery for a request that was already cancelled.
test("an already cancelled placement inspects nothing", async () => {
  const state = setup();
  const signal = AbortSignal.abort();
  expect(await placeFailure(state.boundary.place(placeArgs(placement(), { signal })))).not.toBe(
    "placed",
  );
  expect(state.inspects.count).toBe(0);
});

// Kills: discovery that waits out a pending unit inspect after the placement was cancelled.
test("cancellation interrupts a pending unit inspect", async () => {
  const state = setup();
  const held = Promise.withResolvers<CommandResult>();
  state.inspect = (): Promise<CommandResult> => held.promise;
  const target = placement();
  try {
    const placing = state.boundary.place(placeArgs(target));
    target.cancellation.abort();
    expect(await settledWithin(placing, 1_000)).toBe(true);
    expect(await placeFailure(placing)).toBe("invocation discovery cancelled");
  } finally {
    held.resolve(identity(`${containerId} 31`));
  }
});

// Kills: accepting a failed inspect, a non-numeric unit PID, or extra identity fields.
test.each([
  ["a failed inspect", identity(`${containerId} 31`, 125), "inspect invocation unit"],
  ["a non-numeric PID", identity(`${containerId} 3x`), "invalid invocation unit identity"],
  ["an extra field", identity(`${containerId} 31 7`), "invalid invocation unit identity"],
] as const)("the unit lookup refuses %s", async (_label, answer, reason) => {
  const state = setup();
  state.inspect = (): Promise<CommandResult> => Promise.resolve(answer);
  expect(await placeFailure(state.boundary.place(placeArgs(placement())))).toContain(reason);
  expect(state.cgroups.calls.resolve).toBe(0);
});

// Kills: caching a failed unit lookup, which would fail every later placement in the unit.
test("a failed unit lookup is retried by the next placement", async () => {
  const state = setup();
  state.inspect = (): Promise<CommandResult> => Promise.resolve(identity("", 125));
  expect(await placeFailure(state.boundary.place(placeArgs(placement())))).toContain("inspect");
  state.inspect = (): Promise<CommandResult> => Promise.resolve(identity(`${containerId} 31`));
  await state.boundary.place(placeArgs(placement()));
  expect(state.inspects.count).toBe(2);
});

// Kills: a stop that leaves an outstanding discovery running until the stop budget runs out.
test("stop cancels an outstanding placement before proving it", async () => {
  const { boundary, cgroups } = setup();
  cgroups.roots = [undefined];
  const target = placement();
  const placing = boundary.place(placeArgs(target));
  expect(await failure(boundary.stop(target))).toBe("invocation placement was not proven");
  expect(target.cancellation.signal.aborted).toBe(true);
  expect(await placeFailure(placing)).not.toBe("placed");
});

// Kills: treating a placement that never ran as a proven stop.
test("stop refuses a placement that was never verified", async () => {
  const { boundary, cgroups } = setup();
  expect(await failure(boundary.stop(placement()))).toBe("invocation placement was not proven");
  expect(cgroups.calls).toMatchObject({ kill: 0, ptrace: 0 });
});

// Kills: accepting a reclaimed leaf without the host's ptrace policy.
test("stop of a reclaimed leaf still requires the ptrace policy", async () => {
  const { boundary, cgroups } = setup();
  cgroups.ptrace = (): Promise<void> => Promise.reject(new Error("ptrace scope too low"));
  expect(await failure(boundary.stop(placement({ verified: true })))).toBe("ptrace scope too low");
  cgroups.ptrace = (): Promise<void> => Promise.resolve();
  expect(await failure(boundary.stop(placement({ verified: true })))).toBe("resolved");
  expect(cgroups.calls).toMatchObject({ kill: 0, ptrace: 2 });
});

// Kills: accepting an unproven kill, or skipping the leaf removal or forgetting it after a stop.
test("stop kills, proves and removes the leaf", async () => {
  const { boundary, cgroups } = setup();
  cgroups.killResult = "unproven";
  const unproven = placement({ verified: true, leaf });
  expect(await failure(boundary.stop(unproven))).toBe("invocation cgroup was not proven empty");
  expect(unproven.leaf).toEqual(leaf);
  expect(cgroups.removed).toEqual([]);
  cgroups.killResult = "proven";
  const proven = placement({ verified: true, leaf });
  await boundary.stop(proven);
  expect(cgroups.removed).toEqual([leaf]);
  expect(proven.leaf).toBeUndefined();
});

// Kills: a stop that reads the placement before its write settled.
test("stop waits for a placement write in progress", async () => {
  const { boundary, cgroups } = setup();
  const entered = Promise.withResolvers<undefined>();
  const write = Promise.withResolvers<undefined>();
  cgroups.onPlace = async (): Promise<void> => {
    entered.resolve(undefined);
    await write.promise;
  };
  const target = placement();
  const placing = boundary.place(placeArgs(target));
  await entered.promise;
  const stopping = boundary.stop(target);
  write.resolve(undefined);
  await placing;
  await stopping;
  expect(cgroups.calls.kill).toBe(1);
  expect(cgroups.removed).toEqual([leaf]);
});

// Kills: a stop that kills a leaf while its reclamation may still remove it.
test("stop waits for a reclamation in progress", async () => {
  const { boundary, cgroups } = setup();
  const reclaimed = Promise.withResolvers<boolean>();
  cgroups.reclaimResult = (): Promise<boolean> => reclaimed.promise;
  const target = placement({ verified: true, leaf });
  const reclaiming = boundary.reclaimEmpty(target);
  const stopping = boundary.stop(target);
  expect(await settledWithin(stopping, 100)).toBe(false);
  reclaimed.resolve(true);
  await reclaiming;
  await stopping;
  expect(target.leaf).toBeUndefined();
  expect(cgroups.calls).toMatchObject({ kill: 0, ptrace: 1, reclaim: 1 });
});

// Kills: reclaiming the leaf of an unverified placement or of one whose stop has begun.
test.each([
  ["an unverified placement", (): Placement => placement({ leaf })],
  [
    "a placement being stopped",
    (): Placement => {
      const target = placement({ verified: true, leaf });
      target.cancellation.abort();
      return target;
    },
  ],
] as const)("reclamation leaves %s alone", async (_label, make) => {
  const { boundary, cgroups } = setup();
  const target = make();
  await boundary.reclaimEmpty(target);
  expect(cgroups.calls.reclaim).toBe(0);
  expect(target.leaf).toEqual(leaf);
});

// Kills: forgetting a leaf that was still populated, or running two reclamations of one leaf.
test("reclamation runs once and forgets only a removed leaf", async () => {
  const { boundary, cgroups } = setup();
  const answer = Promise.withResolvers<boolean>();
  cgroups.reclaimResult = (): Promise<boolean> => answer.promise;
  const populated = placement({ verified: true, leaf });
  const first = boundary.reclaimEmpty(populated);
  expect(boundary.reclaimEmpty(populated)).toBe(first);
  answer.resolve(false);
  await first;
  expect(populated.leaf).toEqual(leaf);
  expect(populated.reclaiming).toBeUndefined();
  cgroups.reclaimResult = (): Promise<boolean> => Promise.resolve(true);
  await boundary.reclaimEmpty(populated);
  expect(populated.leaf).toBeUndefined();
  expect(cgroups.calls.reclaim).toBe(2);
});

// Kills: a fence that returns before an outstanding placement or reclamation settles.
test.each(["finished", "reclaiming"] as const)("fence waits for a pending %s", async (field) => {
  const { boundary } = setup();
  const pending = Promise.withResolvers<undefined>();
  const target = placement({ [field]: pending.promise });
  const fencing = boundary.fence([entry(target), unplaced()]);
  expect(await settledWithin(fencing, 100)).toBe(false);
  pending.resolve(undefined);
  expect(await failure(fencing)).toBe("resolved");
});

// Kills: accepting a placement or a reclamation that never settles within the stop budget.
test.each([
  ["finished", "invocation placement did not settle"],
  ["reclaiming", "invocation leaf reclamation did not settle"],
] as const)(
  "fence refuses a %s promise that never settles",
  async (field, reason) => {
    const { boundary } = setup();
    const target = placement({ [field]: new Promise<undefined>(() => undefined) });
    expect(await failure(boundary.fence([entry(target)]))).toBe(reason);
  },
  10_000,
);

// Kills: clearing leaf records without removing the stopped units' leaves, removing one unit
// twice, or keeping leaf records after a whole-unit reap.
test("clearing after a reap removes each stopped unit once and forgets every leaf", async () => {
  const { boundary, cgroups } = setup();
  const other: Unit = { path: "/sys/fs/cgroup/other", containerId };
  const placements = [
    placement({ verified: true, leaf, unit: unitCgroup }),
    placement({ verified: true, leaf: { unitCgroup, leafName: "second" }, unit: unitCgroup }),
    placement({ verified: true, leaf: { unitCgroup: other, leafName: "third" }, unit: other }),
    placement(),
  ];
  await boundary.clearAfterReap(placements.map(entry));
  expect(cgroups.stoppedUnits).toEqual([unitCgroup, other]);
  expect(placements.map((target) => [target.leaf, target.unit])).toEqual([
    [undefined, undefined],
    [undefined, undefined],
    [undefined, undefined],
    [undefined, undefined],
  ]);
});

// Kills: clearing only the units whose placements still hold a leaf. A delegated unit whose leaves
// were all reclaimed, or removed by a targeted stop, keeps its home cgroup and its memory
// controller, and a cgroup that outlives the stop with the controller enabled refuses the unit's
// next start.
test.each([
  [
    "reclaimed",
    (boundary: InvocationBoundary, target: Placement): Promise<void> =>
      boundary.reclaimEmpty(target),
  ],
  [
    "stopped",
    (boundary: InvocationBoundary, target: Placement): Promise<void> => boundary.stop(target),
  ],
] as const)(
  "clearing after a reap clears a unit whose only leaf was %s",
  async (_label, removeLeaf) => {
    const { boundary, cgroups } = setup();
    const target = placement();
    await boundary.place(placeArgs(target));
    await removeLeaf(boundary, target);
    expect(target.leaf).toBeUndefined();
    await boundary.clearAfterReap([entry(target)]);
    expect(cgroups.stoppedUnits).toEqual([unitCgroup]);
  },
);

// Kills: delegating the unit in every placement write, or in none of them.
test("only a unit's first placement write delegates its cgroup", async () => {
  const { boundary, cgroups } = setup();
  await boundary.place(placeArgs(placement()));
  await boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  expect(cgroups.delegated).toEqual([true, false]);
});

// Kills: starting a second write while the delegating one still moves the unit's processes, which
// can take the second write's root back out of the leaf it was just placed in.
test("a placement write waits for the delegating write before it", async () => {
  const { boundary, cgroups } = setup();
  const delegating = Promise.withResolvers<undefined>();
  cgroups.onPlace = async (): Promise<void> => {
    await delegating.promise;
  };
  const first = boundary.place(placeArgs(placement()));
  const second = boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  expect(await settledWithin(second, 50)).toBe(false);
  expect(cgroups.calls.place).toBe(1);
  delegating.resolve(undefined);
  await Promise.all([first, second]);
  expect(cgroups.delegated).toEqual([true, false]);
});

// Kills: counting a failed delegating write as done, which leaves the unit undelegated and its
// leaves without a memory counter until the unit restarts.
test("a failed delegating write leaves the turn to the next write", async () => {
  const { boundary, cgroups } = setup();
  cgroups.onPlace = (): Promise<void> => Promise.reject(new Error("write refused"));
  expect(await placeFailure(boundary.place(placeArgs(placement())))).toBe("write refused");
  cgroups.onPlace = (): Promise<void> => Promise.resolve();
  await boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  await boundary.place(placeArgs(placement({ leafName: "inv-third" })));
  expect(cgroups.delegated).toEqual([true, true, false]);
});

// Kills: keeping a unit's delegation record across a restart. The restarted unit has a new cgroup,
// so its first write must delegate again.
test("the first placement write after a unit is invalidated delegates again", async () => {
  const { boundary, cgroups } = setup();
  await boundary.place(placeArgs(placement()));
  boundary.invalidate("unit");
  await boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  expect(cgroups.delegated).toEqual([true, true]);
});

// Kills: a write cancelled while it waits passing the turn on at once, so the next write starts
// beside the delegating one, or running its own write after the cancellation.
test("a write cancelled while it waits neither runs nor releases the turn early", async () => {
  const { boundary, cgroups } = setup();
  const delegating = Promise.withResolvers<undefined>();
  cgroups.onPlace = async (): Promise<void> => {
    await delegating.promise;
  };
  const first = boundary.place(placeArgs(placement()));
  const waiting = placement({ leafName: "inv-waiting" });
  const cancelled = boundary.place(placeArgs(waiting));
  expect(await settledWithin(cancelled, 20)).toBe(false);
  waiting.cancellation.abort();
  expect(await placeFailure(cancelled)).toBe("invocation discovery cancelled");
  const third = boundary.place(placeArgs(placement({ leafName: "inv-third" })));
  expect(await settledWithin(third, 50)).toBe(false);
  expect(cgroups.calls.place).toBe(1);
  delegating.resolve(undefined);
  await Promise.all([first, third]);
  expect(cgroups.delegated).toEqual([true, false]);
});

// Kills: charging the wait for the delegating write to the budget of the writes behind it, so a
// burst of simultaneous invocations on a loaded host fails placement before their writes start.
test("a write that waited for its turn still gets a full write budget", async () => {
  const { boundary, cgroups } = setup();
  const now = systemClock.now.bind(systemClock);
  let skew = 0;
  const clock = spyOn(systemClock, "now").mockImplementation(() => now() + skew);
  try {
    const delegating = Promise.withResolvers<undefined>();
    cgroups.onPlace = async (): Promise<void> => {
      await delegating.promise;
    };
    const first = boundary.place(placeArgs(placement()));
    const second = boundary.place(placeArgs(placement({ leafName: "inv-second" })));
    expect(await settledWithin(second, 20)).toBe(false);
    skew = 6_000;
    delegating.resolve(undefined);
    await Promise.all([first, second]);
    expect((cgroups.writeDeadline ?? 0) - systemClock.now()).toBeGreaterThan(3_000);
    expect((cgroups.writeDeadline ?? 0) - systemClock.now()).toBeLessThanOrEqual(4_000);
  } finally {
    clock.mockRestore();
  }
});

/** Holds each placement write, in the order they start, until the test settles it. */
function heldWrites(cgroups: FakeCgroups): ReturnType<typeof Promise.withResolvers<undefined>>[] {
  const writes = Array.from({ length: 8 }, () => Promise.withResolvers<undefined>());
  let started = 0;
  cgroups.onPlace = async (): Promise<void> => {
    const write = writes[started];
    started += 1;
    await write?.promise;
  };
  return writes;
}

// Kills: checking the lease only before the wait for the unit's turn, so a write that waited behind
// the delegating one still places an invocation whose lease was superseded meanwhile.
test("a lease superseded while its write waits for the turn is never placed", async () => {
  const { boundary, cgroups } = setup();
  const writes = heldWrites(cgroups);
  let superseded = false;
  const assertCurrent = (): void => {
    if (superseded) throw new Error("lease superseded");
  };
  const first = boundary.place(placeArgs(placement()));
  const waiting = placeArgs(placement({ leafName: "inv-second" }), { assertCurrent });
  const second = boundary.place(waiting);
  expect(await settledWithin(second, 20)).toBe(false);
  superseded = true;
  for (const write of writes) write.resolve(undefined);
  await first;
  expect(await placeFailure(second)).toBe("lease superseded");
  expect(cgroups.calls.place).toBe(1);
});

// Kills: queueing every placement write behind the one before it for the life of the unit. A
// burst of simultaneous invocations is then placed one at a time, and the roots at the back of
// the queue wait in their start gate until it expires.
test("placement writes run together once a delegating write has completed", async () => {
  const { boundary, cgroups } = setup();
  await boundary.place(placeArgs(placement()));
  const writes = heldWrites(cgroups);
  const second = boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  const third = boundary.place(placeArgs(placement({ leafName: "inv-third" })));
  expect(await settledWithin(Promise.all([second, third]), 50)).toBe(false);
  expect(cgroups.calls.place).toBe(3);
  for (const write of writes) write.resolve(undefined);
  await Promise.all([second, third]);
  expect(cgroups.delegated).toEqual([true, false, false]);
});

// Kills: handing the turn from one waiting write to the next after the delegating write is done,
// so the writes that arrived during the delegation still run one at a time.
test("writes that waited for the delegating write run together when it completes", async () => {
  const { boundary, cgroups } = setup();
  const writes = heldWrites(cgroups);
  const first = boundary.place(placeArgs(placement()));
  const second = boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  const third = boundary.place(placeArgs(placement({ leafName: "inv-third" })));
  expect(await settledWithin(Promise.all([second, third]), 50)).toBe(false);
  expect(cgroups.calls.place).toBe(1);
  writes[0]?.resolve(undefined);
  await first;
  expect(await settledWithin(Promise.all([second, third]), 50)).toBe(false);
  expect(cgroups.calls.place).toBe(3);
  for (const write of writes) write.resolve(undefined);
  await Promise.all([second, third]);
  expect(cgroups.delegated).toEqual([true, false, false]);
});

// Kills: every waiting write delegating at once after the delegating write failed. Two delegating
// writes then move the unit's processes together, and one can take the other's root out of its leaf.
test("after a failed delegating write only one waiting write delegates at a time", async () => {
  const { boundary, cgroups } = setup();
  const writes = heldWrites(cgroups);
  const first = boundary.place(placeArgs(placement()));
  const second = boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  const third = boundary.place(placeArgs(placement({ leafName: "inv-third" })));
  expect(await settledWithin(Promise.all([second, third]), 50)).toBe(false);
  writes[0]?.reject(new Error("write refused"));
  expect(await placeFailure(first)).toBe("write refused");
  expect(await settledWithin(Promise.all([second, third]), 50)).toBe(false);
  expect(cgroups.delegated).toEqual([true, true]);
  for (const write of writes.slice(1)) write.resolve(undefined);
  await Promise.all([second, third]);
  expect(cgroups.delegated).toEqual([true, true, false]);
});

// Kills: keeping a unit's turn by its name, so a write of the stopped generation that takes the
// turn over after the restart makes the restarted unit's first write wait and then skip delegating.
test("a write left from before a restart does not hold up the restarted unit's delegation", async () => {
  const { boundary, cgroups } = setup();
  const writes = heldWrites(cgroups);
  const first = boundary.place(placeArgs(placement()));
  const second = boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  expect(await settledWithin(second, 50)).toBe(false);
  boundary.invalidate("unit");
  writes[0]?.reject(new Error("write refused"));
  expect(await placeFailure(first)).toBe("write refused");
  expect(await settledWithin(second, 50)).toBe(false);
  const restarted = boundary.place(placeArgs(placement({ leafName: "inv-restarted" })));
  expect(await settledWithin(restarted, 50)).toBe(false);
  expect(cgroups.delegated).toEqual([true, true, true]);
  for (const write of writes.slice(1)) write.resolve(undefined);
  await Promise.all([second, restarted]);
});

// Kills: delegating, or taking turns, in a unit resolved after the boundary was told to leave units
// undelegated. On a host whose runtime cannot start an exec in a delegated unit the delegation
// fails every later exec, and the turns would queue the unit's writes for nothing.
test("units left undelegated have their writes placed together without delegating", async () => {
  const { boundary, cgroups } = setup();
  boundary.delegateUnits(false);
  const writes = heldWrites(cgroups);
  const first = boundary.place(placeArgs(placement()));
  const second = boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  expect(await settledWithin(Promise.all([first, second]), 50)).toBe(false);
  expect(cgroups.delegated).toEqual([false, false]);
  for (const write of writes) write.resolve(undefined);
  await Promise.all([first, second]);
});

// Kills: letting the boundary's choice stop the probe's own placement from delegating, so a host
// once found unable to exec in a delegated unit is never tried again.
test("a trial placement delegates its unit whatever the boundary's choice", async () => {
  const { boundary, cgroups } = setup();
  boundary.delegateUnits(false);
  await boundary.place(placeArgs(placement(), { trial: true }));
  expect(cgroups.delegated).toEqual([true]);
});

// Kills: applying a changed choice to a unit that already has writes, which starts a delegating
// write beside the writes that unit runs together; or keeping the old choice across a restart.
test("a unit keeps the delegation choice it was resolved with until it restarts", async () => {
  const { boundary, cgroups } = setup();
  boundary.delegateUnits(false);
  await boundary.place(placeArgs(placement()));
  boundary.delegateUnits(true);
  await boundary.place(placeArgs(placement({ leafName: "inv-second" })));
  boundary.invalidate("unit");
  await boundary.place(placeArgs(placement({ leafName: "inv-third" })));
  expect(cgroups.delegated).toEqual([false, false, true]);
});
