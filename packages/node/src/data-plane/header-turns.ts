import { shortHeaderBytes } from "./header-limits.js";

let last: Promise<void> = Promise.resolve();

function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Settles when a long header line may be read. One such step runs in each turn of the event loop,
 * in the order asked for, so requests that are ready together let other work run between them. A
 * short line waits for nothing, and so for no other request.
 */
export function headerTurn(bytes: number): Promise<void> | undefined {
  if (bytes <= shortHeaderBytes) return undefined;
  last = last.then(nextTurn);
  return last;
}
