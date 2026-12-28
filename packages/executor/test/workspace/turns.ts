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

/**
 * Runs `work` and returns the most path lookups, comparisons and encodings done between two turns
 * of the event loop, so that the interval is measured without a clock.
 */
export async function largestStep(work: () => Promise<unknown>): Promise<number> {
  let step = 0;
  let most = 0;
  const targets: readonly (readonly [object, string])[] = [
    [Map.prototype, "get"],
    [Map.prototype, "set"],
    [Set.prototype, "has"],
    [Set.prototype, "add"],
    [Buffer, "compare"],
    [Buffer, "from"],
    [TextEncoder.prototype, "encode"],
  ];
  const originals = targets.map(([target, name]) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (descriptor === undefined) throw new Error(`missing ${name}`);
    const original = descriptor.value as (...args: unknown[]) => unknown;
    Object.defineProperty(target, name, {
      ...descriptor,
      value(this: unknown, ...args: unknown[]): unknown {
        step += 1;
        return Reflect.apply(original, this, args);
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
