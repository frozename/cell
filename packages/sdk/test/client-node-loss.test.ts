import { formatDeferMarker } from "@cell/contract";
import { interpretExit, runClient } from "@cell/sdk";
import { expect, test } from "bun:test";

import { createControl } from "../src/client-control.js";
import { argv, dependencies, recordOutput } from "./client-fixtures.js";

// Kills: letting unreachable control endpoints escape as generic client errors or returning a check failure.
test("an unreachable node produces exit 75 and a transport DEFER verdict", async () => {
  const node = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (): Response => new Response(null, { status: 503 }),
  });
  const endpoint = `https://127.0.0.1:${String(node.port)}`;
  await node.stop(true);

  const output = recordOutput();
  const deps = dependencies({
    ...output.sinks,
    control: createControl(
      { endpoint, bearer: "", spkiPin: `SHA256:${"A".repeat(43)}` },
      { controlTimeoutMs: 1000, acquireSlackMs: 1000 },
    ),
  });
  const rc = await runClient(argv, deps);
  expect(rc).toBe(75);
  expect(output.stderr()).toBe(`${formatDeferMarker("transport")}\n`);
  expect(interpretExit(rc, output.stderr(), "test")).toEqual({
    ran: false,
    reason: "defer:transport",
  });
});
