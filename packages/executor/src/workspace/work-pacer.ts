/** Bytes of hashing or scanning between yields of the event loop. */
const PACE_BYTES = 1024 * 1024;

/** What an item counts for at least, so that many small ones yield as a large one does. */
const ITEM_COST_BYTES = 4096;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Paces byte work the node does in its own process, so that timers and other leases' requests
 * still run during it. `check` runs after every yield and throws to end the work there, for
 * example once its lease has ended.
 */
export class WorkPacer {
  private spent = 0;
  private readonly check: () => void;
  private readonly itemCost: number;

  /** `itemCost` is what each call of `spend` counts for at least; 0 for a caller that knows it. */
  constructor(check: () => void, itemCost = ITEM_COST_BYTES) {
    this.check = check;
    this.itemCost = itemCost;
  }

  /** Counts work already done; a returned promise must settle before the caller does more. */
  readonly spend = (bytes: number): Promise<void> | undefined => {
    this.spent += Math.max(bytes, this.itemCost);
    if (this.spent < PACE_BYTES) return undefined;
    this.spent = 0;
    return this.pause();
  };

  private async pause(): Promise<void> {
    await yieldEventLoop();
    this.check();
  }
}
