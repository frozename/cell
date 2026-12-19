import { formatDeferMarker } from "@cell/contract";
import { type ClientNode, interpretExit, runClient } from "@cell/sdk";
import { expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createControl } from "../src/client-control.js";
import { argv, dependencies, recordOutput } from "./client-fixtures.js";
import { inTemp, runTool } from "./concrete-fixtures.js";

type SeenPost = {
  readonly method: string;
  readonly path: string;
  readonly bodyBytes: number;
};

async function withSilentPinnedHttps(
  run: (node: ClientNode, posts: SeenPost[]) => Promise<void>,
): Promise<void> {
  await inTemp(async (dir): Promise<void> => {
    const key = join(dir, "tls-key");
    const cert = join(dir, "tls-cert");
    await runTool(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=example.invalid",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      dir,
    );
    const ca = await readFile(cert, "utf8");
    const spki = new X509Certificate(ca).publicKey.export({ type: "spki", format: "der" });
    const spkiPin =
      "SHA256:" + createHash("sha256").update(spki).digest("base64").replace(/=+$/, "");
    const posts: SeenPost[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: await readFile(key), cert: ca },
      async fetch(req): Promise<Response> {
        const body = await req.text();
        posts.push({
          method: req.method,
          path: new URL(req.url).pathname,
          bodyBytes: new TextEncoder().encode(body).byteLength,
        });
        return await new Promise<Response>((): void => undefined);
      },
    });
    try {
      await run(
        { endpoint: new URL("/trpc", server.url).href, bearer: "fixture", spkiPin, ca },
        posts,
      );
    } finally {
      await server.stop(true);
    }
  });
}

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
  await withSilentPinnedHttps(async (node, posts): Promise<void> => {
    const output = recordOutput();
    const deps = dependencies({
      ...output.sinks,
      control: createControl(node, { controlTimeoutMs: 300, acquireSlackMs: SLACK_MS }),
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
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      method: "POST",
      path: "/trpc/sandbox.acquire",
    });
    expect(posts[0]?.bodyBytes).toBeGreaterThan(0);
  });
}, 20_000);
