import { systemClock } from "@cell/executor";

import type { InvocationPlacement, InvocationState } from "./invocation-state.js";

import { type ExecRoot, InvocationCgroup, type UnitCgroup } from "./invocation-cgroup.js";
import { type CommandRequest, type CommandResult, podmanFailure, waitWithin } from "./process.js";
import { text } from "./validation.js";

type Management = Pick<ConstructorParameters<typeof InvocationCgroup>[0], "base"> & {
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
};

// Shorter than the wrapper gate; stop cancels discovery independently of this budget.
const PLACEMENT_MS = 4_000;
const STOP_MS = 2_000;

interface PlaceInvocation {
  readonly container: string;
  readonly placement: InvocationPlacement;
  readonly clientPid: number;
  readonly clientExit: Promise<number>;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
}

export class InvocationBoundary {
  private readonly management: Management;
  private readonly cgroups: InvocationCgroup;
  private readonly units = new Map<string, Promise<UnitCgroup>>();

  constructor(management: Management, cgroups = new InvocationCgroup(management)) {
    this.management = management;
    this.cgroups = cgroups;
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
    const expiry = AbortSignal.timeout(PLACEMENT_MS);
    const signal = AbortSignal.any([args.signal, placement.cancellation.signal, expiry]);
    const discovery = AbortSignal.any([signal, client.signal]);
    const deadline = systemClock.now() + PLACEMENT_MS;
    const assertReady = (): void => {
      discovery.throwIfAborted();
      args.assertCurrent();
      if (systemClock.now() >= deadline) throw new Error("placement deadline expired");
    };
    const finished = this.placeWithin(args, signal, discovery, deadline, assertReady);
    placement.finished = finished;
    return finished;
  }

  private async placeWithin(
    args: PlaceInvocation,
    signal: AbortSignal,
    discovery: AbortSignal,
    deadline: number,
    assertReady: () => void,
  ): Promise<void> {
    try {
      await this.placeRoot(args, signal, discovery, deadline, assertReady);
    } catch (cause) {
      args.placement.failedAfterAbort = args.signal.aborted;
      throw new Error("invocation placement unavailable", { cause });
    }
  }

  private async placeRoot(
    { container, placement, clientPid, assertCurrent }: PlaceInvocation,
    signal: AbortSignal,
    discovery: AbortSignal,
    deadline: number,
    assertReady: () => void,
  ): Promise<void> {
    const { group, root } = await untilAborted(discovery, async () => {
      const group = await this.unit(container);
      const root = await this.findRoot(group, placement.leafName, assertReady);
      return { group, root };
    });
    assertReady();
    const leaf = { unitCgroup: group, leafName: placement.leafName };
    placement.leaf = leaf;
    await this.cgroups.place({ ...leaf, root, deadline, clientPid, signal });
    // A short workload can complete as soon as the write succeeds.
    placement.verified = true;
    assertCurrent();
  }

  invalidate(container: string): void {
    this.units.delete(container);
  }

  private unit(container: string): Promise<UnitCgroup> {
    const existing = this.units.get(container);
    if (existing !== undefined) return existing;
    const resolved = this.resolveUnit(container).catch((error: unknown) => {
      if (this.units.get(container) === resolved) this.invalidate(container);
      throw error;
    });
    this.units.set(container, resolved);
    return resolved;
  }

  private async resolveUnit(container: string): Promise<UnitCgroup> {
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
      timeoutMs: PLACEMENT_MS,
      outputMaxBytes: 65_536,
    });
    if (result.code !== 0 || result.timedOut || result.outputLimitReached)
      throw podmanFailure("inspect invocation unit", result);
    const [id, pid, ...extra] = text(result.stdout).trim().split(" ");
    if (id === undefined || pid === undefined || !/^\d+$/.test(pid) || extra.length !== 0)
      throw new Error("invalid invocation unit identity");
    return await this.cgroups.resolveUnitCgroup(Number(pid), id);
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
    if ((await this.cgroups.killAndProve({ leaf, deadline })) !== "proven")
      throw new Error("invocation cgroup was not proven empty");
    await this.cgroups.remove(leaf, deadline);
    delete placement.leaf;
  }

  reclaimEmpty(placement: InvocationPlacement): Promise<void> {
    if (placement.reclaiming !== undefined) return placement.reclaiming;
    const { leaf, verified, cancellation } = placement;
    if (!verified || leaf === undefined || cancellation.signal.aborted) return Promise.resolve();
    const deadline = systemClock.now() + STOP_MS;
    const reclaiming = this.cgroups
      .removeIfEmpty(leaf, deadline)
      .then((removed) => {
        if (removed) delete placement.leaf;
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
    for (const { leaf } of placements) if (leaf) units.set(leaf.unitCgroup.path, leaf.unitCgroup);
    const deadline = systemClock.now() + STOP_MS;
    for (const unit of units.values()) await this.cgroups.removeStoppedUnit(unit, deadline);
    for (const placement of placements) delete placement.leaf;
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

// Only race read-only discovery: stop must still wait for a placement write that has started.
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
