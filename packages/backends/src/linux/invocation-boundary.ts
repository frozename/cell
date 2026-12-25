import { type EnvSource, type ExecSignal, readEnv, systemClock } from "@cell/executor";

import type { InvocationPlacement, InvocationState } from "./invocation-state.js";

import { BackendConfigError } from "./backend-config-error.js";
import { type ExecRoot, InvocationCgroup, type UnitCgroup } from "./invocation-cgroup.js";
import { timedLeaf } from "./leaf-timings.js";
import { type CommandRequest, type CommandResult, podmanFailure, waitWithin } from "./process.js";
import { text } from "./validation.js";

type Management = Pick<ConstructorParameters<typeof InvocationCgroup>[0], "base"> & {
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
};

// The write's budget starts once the exec root is found and the write's turn has come. The root is
// meanwhile in the wrapper's start gate, a fixed 500 polls of 10 ms from the exec's start, which
// discovery, a turn behind the unit's delegating write and the write itself all draw on: a root
// whose gate runs out exits 125 and its placement fails. Stop cancels discovery and the wait for
// the turn independently of either budget.
const PLACEMENT_MS = 4_000;
// Discovery also covers the exec client's start, which grows with the number of simultaneous
// invocations and the host's load. Nothing runs until the write succeeds.
const DISCOVERY_MS = { default: 20_000, min: 1_000, max: 300_000 };
const STOP_MS = 2_000;
// Covers the wait for an in-flight placement and the frozen delivery's own freeze bound.
const SIGNAL_MS = 4_000;

export interface PlacementBudget {
  /** Bound from the exec client's start until its root is found. */
  readonly discoveryMs: number;
}

/** The discovery budget from CELL_INVOCATION_DISCOVERY_TIMEOUT_MS, or the default when unset. */
export function placementBudgetFromEnv(source?: EnvSource): PlacementBudget {
  const configured = readEnv("CELL_INVOCATION_DISCOVERY_TIMEOUT_MS", source);
  if (configured === undefined) return { discoveryMs: DISCOVERY_MS.default };
  const discoveryMs = Number(configured);
  if (!/^\d+$/.test(configured) || discoveryMs < DISCOVERY_MS.min || discoveryMs > DISCOVERY_MS.max)
    throw new BackendConfigError(
      "INVALID_OPTION",
      "CELL_INVOCATION_DISCOVERY_TIMEOUT_MS must be an integer from 1000 to 300000",
    );
  return { discoveryMs };
}

interface PlaceInvocation {
  readonly container: string;
  readonly placement: InvocationPlacement;
  readonly clientPid: number;
  readonly clientExit: Promise<number>;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  /** The probe's placement: it delegates its unit whatever `delegateUnits` last chose. */
  readonly trial?: boolean;
}

/** One generation of a unit: a restart replaces the record, and its cgroup, with a new one. */
interface Unit {
  readonly cgroup: Promise<UnitCgroup>;
  /** Whether the unit's placement writes delegate its cgroup and keep it within its budget. */
  readonly delegates: boolean;
  /**
   * The unit's delegating placement write, as whether it completed. Unset until a write takes the
   * turn, and again after one fails; once it is true the unit's writes no longer take turns. A
   * unit that is to stay undelegated starts with it true.
   */
  turn?: Promise<boolean>;
}

const UNDELEGATED = Promise.resolve(true);

interface UnitIdentity {
  readonly id: string;
  readonly pid: number;
}

export class InvocationBoundary {
  private readonly management: Management;
  private readonly cgroups: InvocationCgroup;
  private readonly units = new Map<string, Unit>();
  private readonly discoveryMs: number;
  private delegating: boolean;

  constructor(
    management: Management,
    cgroups = new InvocationCgroup(management),
    budget: PlacementBudget = { discoveryMs: DISCOVERY_MS.default },
  ) {
    this.management = management;
    this.cgroups = cgroups;
    this.discoveryMs = budget.discoveryMs;
    this.delegating = cgroups.memoryPeak;
  }

  /** Whether a placed invocation's memory peak is read from its own cgroup. */
  get memoryPeak(): boolean {
    return this.cgroups.memoryPeak;
  }

  place(args: PlaceInvocation): Promise<void> {
    const { placement, clientExit } = args;
    const client = new AbortController();
    void clientExit.then(
      () => {
        client.abort();
      },
      () => {
        client.abort();
      },
    );
    const expiry = AbortSignal.timeout(this.discoveryMs);
    const signal = AbortSignal.any([args.signal, placement.cancellation.signal]);
    const discovery = AbortSignal.any([signal, client.signal, expiry]);
    const deadline = systemClock.now() + this.discoveryMs;
    const assertReady = (): void => {
      discovery.throwIfAborted();
      args.assertCurrent();
      if (systemClock.now() >= deadline) throw new Error("placement deadline expired");
    };
    const finished = this.placeWithin(args, signal, discovery, assertReady);
    placement.finished = finished;
    return finished;
  }

  private async placeWithin(
    args: PlaceInvocation,
    signal: AbortSignal,
    discovery: AbortSignal,
    assertReady: () => void,
  ): Promise<void> {
    try {
      await this.placeRoot(args, signal, discovery, assertReady);
    } catch (cause) {
      args.placement.failedAfterAbort = args.signal.aborted;
      throw new Error("invocation placement unavailable", { cause });
    }
  }

  private async placeRoot(
    { container, placement, clientPid, assertCurrent, trial }: PlaceInvocation,
    signal: AbortSignal,
    discovery: AbortSignal,
    assertReady: () => void,
  ): Promise<void> {
    const { timer } = placement;
    const { unit, group, root } = await untilAborted(discovery, async () => {
      const unit = this.unit(container, trial === true);
      const group = await timedLeaf(timer, "unit", () => unit.cgroup);
      const root = await timedLeaf(timer, "root", () =>
        this.findRoot(group, placement.leafName, assertReady),
      );
      return { unit, group, root };
    });
    assertReady();
    const leaf = { unitCgroup: group, leafName: placement.leafName };
    placement.leaf = leaf;
    placement.unit = group;
    placement.root = root;
    await timedLeaf(timer, "place", () =>
      this.write(unit, discovery, assertReady, { ...leaf, root, clientPid, signal }),
    );
    timer?.placed(root);
    // A short workload can complete as soon as the write succeeds.
    placement.verified = true;
    assertCurrent();
  }

  /**
   * Runs the placement write. A delegating write moves every process it finds in the unit cgroup,
   * which could take another invocation's root back out of the leaf a concurrent write had just
   * placed it in. So while a unit is undelegated one write at a time takes the turn and delegates,
   * and the others wait for it; once one has completed, the unit's writes run together and move
   * nothing but their own root. The wait precedes the write, so like discovery it can be cancelled
   * and is not charged to the write's budget.
   */
  private async write(
    unit: Unit,
    discovery: AbortSignal,
    assertReady: () => void,
    request: Parameters<InvocationCgroup["place"]>[0],
  ): Promise<void> {
    const place = async (memory: "delegate" | "keep"): Promise<void> => {
      assertReady();
      const deadline = systemClock.now() + PLACEMENT_MS;
      await this.cgroups.place({ ...request, deadline, ...(unit.delegates ? { memory } : {}) });
    };
    for (;;) {
      const turn = unit.turn;
      if (turn === undefined) break;
      if (await untilAborted(discovery, () => turn)) {
        await place("keep");
        return;
      }
      // The delegating write failed. The first write to resume here takes the turn below before
      // it next yields, so the others find that turn and wait again.
      if (unit.turn === turn) delete unit.turn;
    }
    const own = place("delegate");
    unit.turn = own.then(
      () => true,
      () => false,
    );
    await own;
  }

  invalidate(container: string): void {
    // A restarted unit has a new cgroup, which no write has delegated: it starts a new record, and
    // a write left from the stopped generation keeps the old one.
    this.units.delete(container);
  }

  /**
   * Chooses whether the units resolved from now on have their cgroup delegated; without the
   * memory peak option none ever is. The probe turns it off on a host whose runtime cannot start
   * an exec in a delegated unit: an invocation is still placed in its own cgroup and stopped
   * through it, and only its memory reading is given up. A unit keeps the choice it was resolved
   * with until it restarts, so a change never starts a delegating write beside the writes a unit
   * already runs together.
   */
  delegateUnits(enabled: boolean): void {
    this.delegating = enabled && this.cgroups.memoryPeak;
  }

  /**
   * Whether the leaves of the unit a placement last resolved have a memory counter, read from the
   * unit's own cgroup; see `InvocationCgroup.delegation`. A unit no placement resolved is not.
   */
  async delegation(container: string): Promise<"delegated" | "no-peak" | "refused"> {
    const unit = this.units.get(container);
    if (unit === undefined) return "refused";
    return await this.cgroups.delegation(await unit.cgroup, systemClock.now() + STOP_MS);
  }

  private unit(container: string, trial: boolean): Unit {
    const existing = this.units.get(container);
    if (existing !== undefined) return existing;
    const delegates = this.delegating || (trial && this.cgroups.memoryPeak);
    const unit: Unit = {
      cgroup: this.resolveUnit(container).catch((error: unknown) => {
        if (this.units.get(container) === unit) this.invalidate(container);
        throw error;
      }),
      delegates,
      ...(delegates ? {} : { turn: UNDELEGATED }),
    };
    this.units.set(container, unit);
    return unit;
  }

  private async resolveUnit(container: string): Promise<UnitCgroup> {
    const { id, pid } = await this.identify(container, this.discoveryMs);
    return await this.cgroups.resolveUnitCgroup(pid, id);
  }

  /** The container's ID and its init's host PID, which is 0 while the unit is stopped. */
  private async identify(container: string, timeoutMs: number): Promise<UnitIdentity> {
    const argv = [
      "inspect",
      "--type",
      "container",
      "--format",
      "{{.Id}} {{.State.Pid}}",
      container,
    ];
    const result = await this.management.run({
      ...this.management.base(argv),
      timeoutMs,
      outputMaxBytes: 65_536,
    });
    if (result.code !== 0 || result.timedOut || result.outputLimitReached)
      throw podmanFailure("inspect invocation unit", result);
    const [id, pid, ...extra] = text(result.stdout).trim().split(" ");
    if (id === undefined || pid === undefined || !/^\d+$/.test(pid) || extra.length !== 0)
      throw new Error("invalid invocation unit identity");
    return { id, pid: Number(pid) };
  }

  /**
   * Runs a unit's start and, with the memory peak option, once more after clearing a delegated
   * cgroup that a stop left behind. Such a cgroup still enables a controller for its children, so
   * it accepts no process and the runtime cannot put the unit's init back in it; the clearing
   * after a stop goes by that generation's placements, which may all be gone. Without the option
   * no cgroup is ever delegated, and a failed start is reported as it is with no further launch.
   */
  async startCleared(container: string, start: () => Promise<void>): Promise<void> {
    try {
      await start();
    } catch (error) {
      if (!this.cgroups.memoryPeak || !(await this.clearLeftover(container).catch(() => false)))
        throw error;
      await start();
    }
  }

  private async clearLeftover(container: string): Promise<boolean> {
    const { id } = await this.identify(container, STOP_MS);
    return await this.cgroups.clearLeftoverUnit(id, systemClock.now() + STOP_MS);
  }

  private async findRoot(
    unit: UnitCgroup,
    marker: string,
    assertReady: () => void,
  ): Promise<ExecRoot> {
    for (let delay = 15; ; delay = Math.min(delay * 2, 75)) {
      assertReady();
      const root = await this.cgroups.findExecRoot({ containerId: unit.containerId, marker });
      if (root !== undefined) return root;
      await Bun.sleep(delay);
    }
  }

  async requirePtraceScope(): Promise<void> {
    await this.cgroups.requirePtraceScope();
  }

  async stop(placement: InvocationPlacement): Promise<void> {
    placement.cancellation.abort();
    const deadline = systemClock.now() + STOP_MS;
    await this.awaitPlacement(placement, deadline);
    await this.awaitReclamation(placement, deadline);
    const { leaf, verified } = placement;
    if (!verified) throw new Error("invocation placement was not proven");
    if (leaf === undefined) {
      if (!(await waitWithin(this.requirePtraceScope(), deadline - systemClock.now())))
        throw new Error("host ptrace policy read did not settle");
      return;
    }
    const { timer } = placement;
    const proof = await timedLeaf(timer, "kill", () =>
      this.cgroups.killAndProve({ leaf, deadline }),
    );
    if (proof !== "proven") throw new Error("invocation cgroup was not proven empty");
    await this.recordUsage(placement, deadline);
    await timedLeaf(timer, "remove", () => this.cgroups.remove(leaf, deadline));
    delete placement.leaf;
    timer?.emit("killed");
  }

  /**
   * What the placed invocation's own cgroup counted, read on the host: its CPU seconds and, with
   * the memory peak option, its peak memory in KiB. Each is zero, the contract's "unavailable",
   * when the placement was not proven or its counter cannot be read: the wrapper's own readings
   * are written from inside the unit, so they never stand in. Without the option no peak is
   * returned, and the caller keeps the wrapper's unit-wide figure.
   */
  async usage(placement: InvocationPlacement): Promise<{ cpuS: number; peakRssKiB?: number }> {
    await this.recordUsage(placement, systemClock.now() + STOP_MS);
    const cpuS = (placement.cpuUsec ?? 0) / 1_000_000;
    if (!this.cgroups.memoryPeak) return { cpuS };
    return { cpuS, peakRssKiB: Math.floor((placement.peakBytes ?? 0) / 1024) };
  }

  /** Reads whichever counters are not yet recorded; the files are the host's, so no command runs. */
  private async recordUsage(placement: InvocationPlacement, deadline: number): Promise<void> {
    const { leaf, verified } = placement;
    if (!verified || leaf === undefined) return;
    // An unreadable counter leaves its reading unavailable; it never fails the stop.
    const unavailable = (): undefined => undefined;
    const peak = (): Promise<number | undefined> =>
      this.cgroups.memoryPeak
        ? this.cgroups.memoryPeakBytes(leaf, deadline).catch(unavailable)
        : Promise.resolve(undefined);
    const [cpuUsec, peakBytes] = await Promise.all([
      placement.cpuUsec ?? this.cgroups.cpuUsec(leaf, deadline).catch(unavailable),
      placement.peakBytes ?? peak(),
    ]);
    if (cpuUsec !== undefined) placement.cpuUsec = cpuUsec;
    if (peakBytes !== undefined) placement.peakBytes = peakBytes;
  }

  /**
   * Signals the placed invocation's payload group. A placement still in flight is awaited, since
   * its gate holds the payload until it lands; one that is unproven, cancelled or reclaimed has no
   * group to signal.
   */
  async signal(placement: InvocationPlacement, sig: ExecSignal): Promise<boolean> {
    const deadline = systemClock.now() + SIGNAL_MS;
    try {
      await this.awaitPlacement(placement, deadline);
    } catch {
      return false;
    }
    const { leaf, root, verified, cancellation } = placement;
    if (!verified || leaf === undefined || root === undefined || cancellation.signal.aborted)
      return false;
    return await this.cgroups.signalGroup({ leaf, root, sig, deadline });
  }

  reclaimEmpty(placement: InvocationPlacement): Promise<void> {
    if (placement.reclaiming !== undefined) return placement.reclaiming;
    const { leaf, verified, cancellation, timer } = placement;
    if (!verified || leaf === undefined || cancellation.signal.aborted) return Promise.resolve();
    const deadline = systemClock.now() + STOP_MS;
    const reclaiming = timedLeaf(timer, "remove", () => this.cgroups.removeIfEmpty(leaf, deadline))
      .then((removed) => {
        if (removed) delete placement.leaf;
        if (removed) timer?.emit("reclaimed");
      })
      .catch(() => undefined)
      .finally(() => {
        delete placement.reclaiming;
      });
    placement.reclaiming = reclaiming;
    return reclaiming;
  }

  async fence(entries: Iterable<InvocationState>): Promise<void> {
    const deadline = systemClock.now() + STOP_MS;
    await Promise.all(
      [...entries].map(async ({ placement }) => {
        if (placement === undefined) return;
        await this.awaitPlacement(placement, deadline);
        await this.awaitReclamation(placement, deadline);
      }),
    );
  }

  async clearAfterReap(entries: Iterable<InvocationState>): Promise<void> {
    const units = new Map<string, UnitCgroup>();
    const placements = [...entries].flatMap(({ placement }) => placement ?? []);
    // Only a delegated unit keeps anything once its leaves are gone, so without the memory peak
    // option a unit is cleared only while one of its placements still holds a leaf.
    for (const { leaf, unit } of placements) {
      const stopped = this.cgroups.memoryPeak ? unit : leaf?.unitCgroup;
      if (stopped) units.set(stopped.path, stopped);
    }
    const deadline = systemClock.now() + STOP_MS;
    for (const unit of units.values()) await this.cgroups.removeStoppedUnit(unit, deadline);
    for (const placement of placements) {
      delete placement.leaf;
      delete placement.unit;
    }
  }

  private async awaitReclamation(placement: InvocationPlacement, deadline: number): Promise<void> {
    if (placement.reclaiming === undefined) return;
    if (!(await waitWithin(placement.reclaiming, deadline - systemClock.now())))
      throw new Error("invocation leaf reclamation did not settle");
  }

  private async awaitPlacement(placement: InvocationPlacement, deadline: number): Promise<void> {
    const settled = await waitWithin(
      placement.finished?.catch(() => undefined) ?? Promise.resolve(),
      deadline - systemClock.now(),
    );
    if (!settled) throw new Error("invocation placement did not settle");
  }
}

// Only race what precedes the write, which is read-only discovery and the wait for the unit's
// delegation turn: stop must still wait for a placement write that has started.
async function untilAborted<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const abort = Promise.withResolvers<never>();
  const onAbort = (): void => {
    abort.reject(new Error("invocation discovery cancelled"));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([abort.promise, read()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
