import { expect, spyOn, test } from "bun:test";

import { sweepEmbedder } from "./main.js";

// Kills: treating one rejected sweep as the end of the sweep loop.
test("sweep loop continues after a rejected inventory", async () => {
  const stop = new AbortController();
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  let sweeps = 0;
  const running = sweepEmbedder(
    {
      control: {
        sweep: (): Promise<void> => {
          sweeps++;
          return sweeps === 1 ? Promise.reject(new Error("inventory failed")) : Promise.resolve();
        },
      },
    },
    stop.signal,
    2,
  );
  try {
    for (let attempt = 0; attempt < 100 && sweeps < 2; attempt++) await Bun.sleep(2);
    expect(sweeps).toBeGreaterThan(1);
  } finally {
    stop.abort();
    await running;
    errors.mockRestore();
  }
});
