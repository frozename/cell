import { KeyedMap } from "@cell/contract/untrusted";

/** Runs `work` while counting the event loop turns other work gets; `turn` sees each count. */
export async function turnsDuring(
  work: () => Promise<unknown>,
  turn: (count: number) => void = () => undefined,
): Promise<{ outcome: unknown; turns: number }> {
  let turns = 0;
  let running = true;
  const next = (): void => {
    if (!running) return;
    turns += 1;
    turn(turns);
    setImmediate(next);
  };
  setImmediate(next);
  const outcome = await work().catch((error: unknown) => error);
  running = false;
  return { outcome, turns };
}

/** A method whose calls count as work, and how much one call counts for: 1 unless `cost` says. */
type Counted = readonly [
  target: object,
  name: string,
  cost?: (self: unknown, args: unknown[], result: unknown) => number,
];

const lookups: readonly Counted[] = [
  [KeyedMap.prototype, "get"],
  [KeyedMap.prototype, "has"],
  [KeyedMap.prototype, "set"],
  [Map.prototype, "get"],
  [Map.prototype, "set"],
  [Set.prototype, "has"],
  [Set.prototype, "add"],
  [Buffer, "compare"],
  [Buffer, "from"],
  [TextEncoder.prototype, "encode"],
];

/**
 * Runs `work` and returns the most work done between two turns of the event loop, so that the
 * interval is measured without a clock. Work is path lookups, comparisons and encodings unless
 * the caller names other methods.
 */
export async function largestStep(
  work: () => Promise<unknown>,
  targets: readonly Counted[] = lookups,
): Promise<number> {
  let step = 0;
  let most = 0;
  const originals = targets.map(([target, name, cost = (): number => 1]) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (descriptor === undefined) throw new Error(`missing ${name}`);
    const original = descriptor.value as (...args: unknown[]) => unknown;
    Object.defineProperty(target, name, {
      ...descriptor,
      value(this: unknown, ...args: unknown[]): unknown {
        const result: unknown = Reflect.apply(original, this, args);
        step += cost(this, args, result);
        return result;
      },
    });
    return { target, name, descriptor };
  });
  try {
    await turnsDuring(work, () => {
      most = Math.max(most, step);
      step = 0;
    });
  } finally {
    for (const { target, name, descriptor } of originals)
      Object.defineProperty(target, name, descriptor);
  }
  return Math.max(most, step);
}
