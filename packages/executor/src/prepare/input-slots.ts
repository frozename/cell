import { abortError, type Release } from "./locks.js";

export interface InputSlotLimits {
  readonly perClient: number;
  readonly perNode: number;
}

/**
 * Each prepare reads up to 64 MiB of inputs and shares one event loop with the others, so few run
 * at once. A client may hold only a part of the node's slots, however many leases it has.
 */
export const DEFAULT_INPUT_SLOT_LIMITS: Readonly<InputSlotLimits> = Object.freeze({
  perClient: 2,
  perNode: 6,
});

interface Waiter {
  readonly client: string;
  readonly grant: () => void;
}

/**
 * Limits how many prepares read and check their inputs at once. Free slots go to the earliest
 * waiter whose client is below its own limit, so a client that waits for its own slots never
 * delays another. A holder takes no other slot or lock, so waiters cannot block each other.
 */
export class InputSlots {
  private readonly limits: InputSlotLimits;
  private readonly held = new Map<string, number>();
  private readonly waiting = new Set<Waiter>();
  private total = 0;

  constructor(limits: InputSlotLimits = DEFAULT_INPUT_SLOT_LIMITS) {
    this.limits = limits;
  }

  /** @internal */
  get state(): { readonly held: number; readonly clients: number; readonly waiting: number } {
    return { held: this.total, clients: this.held.size, waiting: this.waiting.size };
  }

  /** Rejects once `signal` is aborted; a slot it has granted is held until it is released. */
  acquire(client: string, signal: AbortSignal): Promise<Release> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        this.waiting.delete(waiter);
        reject(abortError(signal));
      };
      const waiter: Waiter = {
        client,
        grant: (): void => {
          signal.removeEventListener("abort", onAbort);
          resolve(this.hold(client));
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.add(waiter);
      this.drain();
    });
  }

  private hold(client: string): Release {
    this.total += 1;
    this.held.set(client, (this.held.get(client) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const left = (this.held.get(client) ?? 0) - 1;
      if (left > 0) this.held.set(client, left);
      else this.held.delete(client);
      this.drain();
    };
  }

  private drain(): void {
    for (const waiter of this.waiting) {
      if (this.total >= this.limits.perNode) return;
      if ((this.held.get(waiter.client) ?? 0) >= this.limits.perClient) continue;
      this.waiting.delete(waiter);
      waiter.grant();
    }
  }
}
