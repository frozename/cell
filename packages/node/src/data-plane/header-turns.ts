import { shortHeaderBytes } from "./header-limits.js";

/** The most bytes of a long header line that are read in one turn of the event loop. */
export const headerStepBytes = 256 * 1024;

let last: Promise<void> = Promise.resolve();

function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Reads a header line of `bytes` from its beginning to its end. `step` reads at most the bytes it
 * is given and answers undefined until it has read the last ones.
 *
 * The steps for a long line run one in each turn of the event loop, so other work runs between
 * them. Long lines are read one after the other in the order asked for, so that what a reader
 * holds between its steps is held for one line at a time. A short line is read at once and waits
 * for no other request. `ended` is asked before each step of a long line; once it answers true
 * nothing more is read, and the result is undefined.
 */
export async function readHeaderLine<T extends string>(
  bytes: number,
  step: (maxBytes: number) => T | undefined,
  ended: () => boolean,
): Promise<T | undefined> {
  if (bytes <= shortHeaderBytes) return readAtOnce(step);
  const earlier = last;
  const { promise, resolve } = Promise.withResolvers<undefined>();
  last = promise;
  await earlier;
  try {
    for (;;) {
      await nextTurn();
      if (ended()) return undefined;
      const result = step(headerStepBytes);
      if (result !== undefined) return result;
    }
  } finally {
    resolve(undefined);
  }
}

function readAtOnce<T>(step: (maxBytes: number) => T | undefined): T {
  let result: T | undefined;
  while (result === undefined) result = step(shortHeaderBytes);
  return result;
}
