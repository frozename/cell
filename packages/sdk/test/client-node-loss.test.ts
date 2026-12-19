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
    fetch: (): Response => new Response(),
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

// The acquire request's waitMs (see buildCliAcquire), the slack the test configures, and headroom for
// scheduling jitter on a loaded runner.
const REQUEST_WAIT_MS = 5000;
const SLACK_MS = 300;
const MARGIN_MS = 3000;

// Kills: removing the control deadline (a peer that accepts the connection and never answers would
// hang the client) or retrying the acquire after it may have reached the node.
test("a silent node is abandoned within the deadline after exactly one attempt", async () => {
  let connections = 0;
  const silent = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(): void {
        connections += 1;
      },
      data: (): void => undefined,
    },
  });
  try {
    const output = recordOutput();
    const deps = dependencies({
      ...output.sinks,
      control: createControl(
        {
          endpoint: `https://127.0.0.1:${String(silent.port)}`,
          bearer: "",
          spkiPin: `SHA256:${"A".repeat(43)}`,
        },
        { controlTimeoutMs: 300, acquireSlackMs: SLACK_MS },
      ),
    });
    const started = performance.now();
    const rc = await runClient(argv, deps);
    // An acquire waits its request wait plus the slack, then gives up.
    expect(performance.now() - started).toBeLessThan(REQUEST_WAIT_MS + SLACK_MS + MARGIN_MS);
    expect(rc).toBe(75);
    expect(output.stderr()).toBe(`${formatDeferMarker("transport")}\n`);
    expect(interpretExit(rc, output.stderr(), "test")).toEqual({
      ran: false,
      reason: "defer:transport",
    });
    // Whether Bun's connection handling surfaces the one attempt to the open handler can vary, so
    // zero is tolerated; a retry of the acquire would show as two or more.
    expect(connections).toBeLessThanOrEqual(1);
  } finally {
    silent.stop(true);
  }
}, 20_000);
