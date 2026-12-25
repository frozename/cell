import { UnitRemovalUnproven } from "@cell/executor";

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
   * does not hold the lease's generation gets the current one. A lease with no generation left is
   * refused here, since startUnit has no launch after this to refuse it.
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
    if (generation === undefined) throw new Error("isolation lease is stopping or closed");
    await (this.inflight.get(leaseId) ?? this.begin(leaseId, generation));
    assertOpen();
    if (!this.lifecycle.isCurrentGeneration(leaseId, generation))
      throw new Error("isolation lease is stopping or closed");
    assertNotCancelled(signal);
  }

  async releaseFailedStart(leaseId: string, startup: unknown): Promise<void> {
    const generation = this.lifecycle.currentGeneration(leaseId);
    try {
      await this.release(leaseId);
    } catch (cleanup) {
      throw new UnitRemovalUnproven(startup, cleanup, async () => {
        // Another caller's release ends the generation, and has then proven the removal itself.
        if (this.lifecycle.currentGeneration(leaseId) === generation) await this.release(leaseId);
      });
    }
  }

  /**
   * A failed create leaves the lease registered, either with no container again or retired, so
   * the lease is never released under a holder that still has it.
   */
  private begin(leaseId: string, generation: symbol): Promise<void> {
    const attempt = this.lifecycle.materialize(leaseId, generation).finally(() => {
      this.inflight.delete(leaseId);
    });
    this.inflight.set(leaseId, attempt);
    return attempt;
  }
}
