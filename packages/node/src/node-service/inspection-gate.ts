import { type InspectionSlot, SyncLeaseInvalid } from "@cell/executor";

import type { NodeServiceDependencies } from "./types.js";

const defaultInspections = 8;
const defaultInspectionsPerClient = 4;

type Limits = Pick<NodeServiceDependencies, "maxInspections" | "maxInspectionsPerClient">;

interface Waiter {
  readonly clientId: string;
  readonly start: () => void;
}

/**
 * Bounds the workspace inspections that run at once, per client and in total. The rows of an
 * inspection are held in the node process and follow the tree in the workspace, not the request,
 * so no budget sees them before they are there. An inspection past a bound waits; the one that
 * has waited longest starts first, unless its client is at its own bound. A slot is held only by
 * work that never waits for another one.
 */
export class InspectionGate {
  private readonly total: number;
  private readonly perClient: number;
  private running = 0;
  private readonly byClient = new Map<string, number>();
  private readonly waiting = new Set<Waiter>();

  constructor(limits: Limits) {
    this.total = limits.maxInspections ?? defaultInspections;
    this.perClient = limits.maxInspectionsPerClient ?? defaultInspectionsPerClient;
  }

  slotFor(clientId: string): InspectionSlot {
    return async (signal, inspect) => {
      await this.enter(clientId, signal);
      try {
        return await inspect();
      } finally {
        this.count(clientId, -1);
        this.startNext();
      }
    };
  }

  private hasRoom(clientId: string): boolean {
    return this.running < this.total && (this.byClient.get(clientId) ?? 0) < this.perClient;
  }

  private count(clientId: string, change: 1 | -1): void {
    this.running += change;
    const running = (this.byClient.get(clientId) ?? 0) + change;
    if (running === 0) this.byClient.delete(clientId);
    else this.byClient.set(clientId, running);
  }

  /** Resolves with the slot counted, or rejects once `signal` aborts and leaves nothing behind. */
  private async enter(clientId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new SyncLeaseInvalid();
    if (this.hasRoom(clientId)) {
      this.count(clientId, 1);
      return;
    }
    const slot = Promise.withResolvers<undefined>();
    const waiter: Waiter = {
      clientId,
      start: () => {
        signal.removeEventListener("abort", leave);
        slot.resolve(undefined);
      },
    };
    const leave = (): void => {
      this.waiting.delete(waiter);
      slot.reject(new SyncLeaseInvalid());
    };
    this.waiting.add(waiter);
    signal.addEventListener("abort", leave, { once: true });
    await slot.promise;
  }

  private startNext(): void {
    for (const waiter of this.waiting) {
      if (!this.hasRoom(waiter.clientId)) continue;
      this.waiting.delete(waiter);
      this.count(waiter.clientId, 1);
      waiter.start();
    }
  }
}
