import type { ContainerLifecycle } from "./container.js";
import type { CreateUnitArgs } from "./types.js";
import type { UncreatedLeases } from "./uncreated-leases.js";

/** Throws when the signal fired; a function, so a check after an await is not narrowed away. */
function assertNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("invocation cancelled before launch");
}

/**
 * Every way a lease's container comes into being: the eager create at `createLease`, and the
 * deferred create at the first operation that needs the unit. Each first-use entry point calls
 * `ensure`, so the create has one fence (the teardown queue and the beforeUnitReplacement
 * mark), one generation check and one cancellation rule wherever it starts.
 */
export class FirstUse {
  private readonly lifecycle: ContainerLifecycle;
  private readonly release: (leaseId: string) => Promise<void>;
  private readonly marks: Pick<UncreatedLeases, "mark" | "clear">;
  /** The first create of each lease while it runs, so a second first use waits for it. */
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(
    lifecycle: ContainerLifecycle,
    release: (leaseId: string) => Promise<void>,
    marks: Pick<UncreatedLeases, "mark" | "clear">,
  ) {
    this.lifecycle = lifecycle;
    this.release = release;
    this.marks = marks;
  }

  /** True while the lease has no container, or its first one is being created. */
  needed(leaseId: string): boolean {
    return this.inflight.has(leaseId) || this.lifecycle.isUncreated(leaseId);
  }

  /**
   * Registers a lazy lease behind its durable mark. The mark is written first, so no first use can
   * clear it before it exists. A refused registration takes it back, unless another registration
   * of the same lease still has no container and needs it.
   */
  async registerUncreated(args: CreateUnitArgs, workspace: string): Promise<symbol> {
    const { leaseId } = args;
    await this.marks.mark(leaseId);
    try {
      return this.lifecycle.register(args, workspace);
    } catch (error) {
      if (!this.lifecycle.isUncreated(leaseId))
        await this.marks.clear(leaseId).catch((cleanup: unknown) => {
          console.error("uncreated lease mark cleanup failed", cleanup);
        });
      throw error;
    }
  }

  async createStarted(args: CreateUnitArgs, workspace: string): Promise<symbol> {
    const { leaseId } = args;
    const generation = await this.lifecycle.create(args, workspace);
    try {
      this.lifecycle.assertExecutionOpen(leaseId, generation);
      await this.lifecycle.start(leaseId);
      this.lifecycle.assertExecutionOpen(leaseId, generation);
    } catch (error) {
      if (this.lifecycle.isCurrentGeneration(leaseId, generation))
        await this.releaseFailedStart(leaseId, error);
      throw error;
    }
    return generation;
  }

  /**
   * Returns once the lease has its container, creating it if this is the first use. A caller that
   * does not hold the lease's generation gets the current one; a lease that is already gone is
   * left for the launch to refuse.
   */
  async ensure(
    leaseId: string,
    expected: symbol | undefined,
    signal: AbortSignal,
    assertOpen: () => void = (): void => undefined,
  ): Promise<void> {
    // A lease with a container, or none left to open, is not a first use: nothing changes for it.
    if (!this.needed(leaseId)) return;
    assertOpen();
    assertNotCancelled(signal);
    const generation = expected ?? this.lifecycle.currentGeneration(leaseId);
    if (generation === undefined) return;
    await (this.inflight.get(leaseId) ?? this.begin(leaseId, generation));
    assertOpen();
    if (!this.lifecycle.isCurrentGeneration(leaseId, generation))
      throw new Error("isolation lease is stopping or closed");
    assertNotCancelled(signal);
  }

  async releaseFailedStart(leaseId: string, startup: unknown): Promise<void> {
    try {
      await this.release(leaseId);
    } catch (cleanup) {
      throw new AggregateError([startup, cleanup], "slot must be retired: failed lease release", {
        cause: cleanup,
      });
    }
  }

  private begin(leaseId: string, generation: symbol): Promise<void> {
    const attempt = this.materialize(leaseId, generation).finally(() => {
      this.inflight.delete(leaseId);
    });
    this.inflight.set(leaseId, attempt);
    return attempt;
  }

  private async materialize(leaseId: string, generation: symbol): Promise<void> {
    try {
      await this.lifecycle.materialize(leaseId, generation);
    } catch (error) {
      // Only a create attempt that failed needs release; a refusal before one leaves the lease intact.
      const attempted = !this.lifecycle.isUncreated(leaseId);
      if (attempted && this.lifecycle.isCurrentGeneration(leaseId, generation))
        await this.releaseFailedStart(leaseId, error);
      throw error;
    }
  }
}
