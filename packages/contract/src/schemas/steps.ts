/**
 * Work cut into steps, so that one implementation serves a caller that wants the result at once
 * and a host that has to run other work in between. Each step yields what it cost, in the time it
 * takes to examine one byte.
 */
export type Steps<T> = Generator<number, T, undefined>;

/**
 * Told the cost of the work done since the last call; the work waits for the promise it returns.
 * A rejection ends the work with that error and no result.
 */
export type Spent = (cost: number) => Promise<void> | undefined;

/** Below this cost steps are gathered, so that a host is not asked after every short one. */
const gatheredCost = 4096;

export function runSteps<T>(steps: Steps<T>): T {
  let step = steps.next();
  while (step.done !== true) step = steps.next();
  return step.value;
}

export async function runStepsPaced<T>(steps: Steps<T>, spent: Spent): Promise<T> {
  let cost = 0;
  let step = steps.next();
  while (step.done !== true) {
    cost += step.value;
    if (cost >= gatheredCost) {
      const pause = spent(cost);
      cost = 0;
      if (pause !== undefined) await pause;
    }
    step = steps.next();
  }
  return step.value;
}
