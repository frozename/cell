import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { cleanup, harness, image, limits } from "./harness.js";

// Kills: metrics framing reuses the invocation cleanup marker or a fixed nonce.
test("uses fresh metrics markers separate from the cleanup environment", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({ leaseId: "nonce", kind: "terminal", limits, image });
    for (let index = 0; index < 2; index += 1) {
      await state.backend.execUnit({
        leaseId: "nonce",
        execId: `nonce-${String(index)}`,
        argv: ["true"],
        cwd: ".",
        env: {},
        stdin: null,
        limits,
        signal: new AbortController().signal,
      });
    }
    const argv = await readFile(state.argvLog, "utf8");
    const markers = argv.match(/cell-metrics-[a-f0-9-]{36}/g) ?? [];
    expect(markers).toHaveLength(2);
    expect(markers[0]).not.toBe(markers[1]);
    expect(await readFile(state.envLog, "utf8")).not.toContain("cell-metrics-");
  } finally {
    await cleanup(state.root);
  }
});
