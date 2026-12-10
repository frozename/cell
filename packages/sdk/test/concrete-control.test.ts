import { expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { type ClientNode, createClientDependencies, DeferError } from "../src/index.js";
import { execToken, grant } from "./client-fixtures.js";
import { failureOf, inTemp, options, runTool, withSilentTcp } from "./concrete-fixtures.js";

type Seen = {
  url: string;
  authorization: string | null;
  contentType: string | null;
  method: string;
  body: string;
};

async function withHttps(
  run: (dir: string, node: ClientNode, seen: Seen[]) => Promise<void>,
  responseBody: Readonly<Record<string, unknown>> | (() => Response | Promise<Response>),
  altName = "IP:127.0.0.1",
  status = 200,
): Promise<void> {
  await inTemp(async (dir) => {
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
        "subjectAltName=" + altName,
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
    const seen: Seen[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: await readFile(key), cert: ca },
      async fetch(req) {
        seen.push({
          url: new URL(req.url).pathname + new URL(req.url).search,
          authorization: req.headers.get("authorization"),
          contentType: req.headers.get("content-type"),
          method: req.method,
          body: await req.text(),
        });
        if (typeof responseBody === "function") return await responseBody();
        return Response.json(responseBody[new URL(req.url).pathname] ?? responseBody, { status });
      },
    });
    try {
      await run(
        dir,
        { endpoint: new URL("/trpc", server.url).href, bearer: "fixture", spkiPin, ca },
        seen,
      );
    } finally {
      await server.stop(true);
    }
  });
}

// Kills: sending mutations in a batch or authenticating outside the Authorization header.
test("sends a pinned, unbatched JSON POST only to the named tRPC procedure", async () => {
  await withHttps(
    async (dir, node, seen) => {
      const { control } = createClientDependencies({ ...options(dir), nodes: [node] });
      await control.release({ leaseId: "lease" });
      expect(seen).toEqual([
        {
          url: "/trpc/sandbox.release",
          authorization: "Bearer fixture",
          contentType: "application/json",
          method: "POST",
          body: '{"leaseId":"lease"}',
        },
      ]);
    },
    { result: { data: { released: true } } },
  );
});

// Kills: cross-wiring acquire and renewal or treating their successful response data as a generic acknowledgment.
test("validates lease grants and exact renewal token replies from their procedures", async () => {
  const acquired = grant();
  const renewed = { ok: true, expiresAt: 920, execToken: execToken(20, 920) } as const;
  await withHttps(
    async (dir, node, seen) => {
      const { control } = createClientDependencies({ ...options(dir), nodes: [node] });
      const acquire = {
        client: "client",
        kind: "check",
        class: "check-m",
        tag: "tag",
        ttlS: 900,
        priority: 3,
        preemptible: true,
        requirements: {},
        waitMs: 5000,
      } as const;
      const renew = { leaseId: acquired.leaseId, ttlS: 900 };
      expect(await control.acquire(acquire)).toEqual(acquired);
      expect(await control.renew(renew)).toEqual(renewed);
      expect(seen.map(({ url, body }) => [url, body])).toEqual([
        ["/trpc/sandbox.acquire", JSON.stringify(acquire)],
        ["/trpc/sandbox.renew", JSON.stringify(renew)],
      ]);
    },
    {
      "/trpc/sandbox.acquire": { result: { data: acquired } },
      "/trpc/sandbox.renew": { result: { data: renewed } },
    },
  );
});

const releaseSuccess = { result: { data: { released: true } } };

// Kills: leaving fetch without a deadline or mapping an aborted fetch to a non-transport error.
test("bounds a control call when the TCP peer never replies", async () => {
  await withSilentTcp(async (port, accepted, watchdogFired) => {
    const node: ClientNode = {
      endpoint: `https://127.0.0.1:${String(port)}/trpc`,
      spkiPin: "SHA256:" + "A".repeat(43),
      bearer: "fixture",
    };
    await inTemp(async (dir) => {
      const { control } = createClientDependencies({
        ...options(dir),
        nodes: [node],
        controlTimeoutMs: 300,
      });
      const error: unknown = await control
        .release({ leaseId: "lease" })
        .catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(DeferError);
      expect(error).toMatchObject({ reason: "transport" });
      expect(accepted()).toBe(1);
      expect(watchdogFired()).toBe(false);
    });
  });
});

// Kills: using the short generic timeout or acquire slack alone for a queued acquire.
test("allows an acquire to wait for node admission", async () => {
  const acquired = grant();
  await withHttps(
    async (dir, node) => {
      const { control } = createClientDependencies({
        ...options(dir),
        nodes: [node],
        controlTimeoutMs: 50,
        acquireSlackMs: 100,
      });
      expect(
        await control.acquire({
          client: "client",
          kind: "check",
          class: "check-m",
          tag: "tag",
          ttlS: 900,
          priority: 3,
          preemptible: true,
          requirements: {},
          waitMs: 1500,
        }),
      ).toEqual(acquired);
    },
    async () => {
      await Bun.sleep(250);
      return Response.json({ result: { data: acquired } });
    },
  );
});

// Kills: dropping the deadline once the headers arrive instead of bounding the full body read.
test("keeps the control deadline through body consumption", async () => {
  await withHttps(
    async (dir, node, seen) => {
      const { control } = createClientDependencies({
        ...options(dir),
        nodes: [node],
        controlTimeoutMs: 400,
      });
      expect(await failureOf(control.release({ leaseId: "lease" }))).toMatchObject({
        reason: "transport",
      });
      expect(seen).toHaveLength(1);
    },
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(stream): Promise<void> {
            stream.enqueue(new TextEncoder().encode("{"));
            await Bun.sleep(1000);
            stream.enqueue(new TextEncoder().encode(JSON.stringify(releaseSuccess).slice(1)));
            stream.close();
          },
        }),
      ),
  );
});

// Kills: trusting Content-Length or reading a streamed reply without applying the 16 MiB byte cap.
test("rejects a valid streamed control envelope over the body cap", async () => {
  await withHttps(
    async (dir, node, seen) => {
      const { control } = createClientDependencies({ ...options(dir), nodes: [node] });
      expect(await failureOf(control.release({ leaseId: "lease" }))).toMatchObject({
        reason: "transport",
      });
      expect(seen).toHaveLength(1);
    },
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(stream): void {
            const encoder = new TextEncoder();
            stream.enqueue(
              encoder.encode(JSON.stringify(releaseSuccess).slice(0, -1) + ',"extra":"'),
            );
            const chunk = encoder.encode("é".repeat(512 * 1024));
            for (let index = 0; index < 16; index++) stream.enqueue(chunk);
            stream.enqueue(encoder.encode('"}'));
            stream.close();
          },
        }),
      ),
  );
});

// Kills: accepting a successful result envelope on a failed HTTP status.
test("rejects an HTTP 500 success envelope", async () => {
  await withHttps(
    async (dir, node) => {
      const { control } = createClientDependencies({ ...options(dir), nodes: [node] });
      expect(await failureOf(control.release({ leaseId: "lease" }))).toMatchObject({
        reason: "transport",
      });
    },
    releaseSuccess,
    undefined,
    500,
  );
});

// Kills: interpreting the tRPC application code in an ambiguous or structurally incomplete envelope.
test.each([
  { ...releaseSuccess, error: { message: "denied", code: -32001, data: { code: "UNAUTHORIZED" } } },
  { error: { data: { code: "UNAUTHORIZED" } } },
])("rejects contradictory or incomplete errors (%j)", async (body) => {
  await withHttps(async (dir, node) => {
    const { control } = createClientDependencies({ ...options(dir), nodes: [node] });
    expect(await failureOf(control.release({ leaseId: "lease" }))).toMatchObject({
      reason: "transport",
    });
  }, body);
});

// Kills: bearer transmission on a trusted-chain connection with the wrong or absent leaf pin, including after a successful request.
test("never transmits a bearer on a connection lacking the expected pin", async () => {
  await withHttps(
    async (dir, node, seen) => {
      const release = (target: ClientNode): Promise<void> =>
        createClientDependencies({ ...options(dir), nodes: [target] }).control.release({
          leaseId: "lease",
        });
      await release(node);
      expect(
        await release({ ...node, spkiPin: "SHA256:" + "A".repeat(43) }).catch(
          (error: unknown) => error,
        ),
      ).toMatchObject({ reason: "transport" });
      // The empty pin checks format validation rather than TLS identity.
      expect(
        await release({ ...node, spkiPin: "" }).catch((error: unknown) => error),
      ).toMatchObject({
        reason: "transport",
      });
      expect(seen.map(({ authorization }) => authorization)).toEqual(["Bearer fixture"]);
    },
    { result: { data: { released: true } } },
  );
});

// Kills: reusing an idle connection whose TLS handshake never checked the requested pin.
test("does not send a bearer over a warmed, unpinned HTTPS connection", async () => {
  await withHttps(async (dir, node, seen) => {
    const response = await fetch(node.endpoint, { tls: { ca: node.ca }, keepalive: true });
    expect(await response.json()).toEqual(releaseSuccess);
    const { control } = createClientDependencies({
      ...options(dir),
      nodes: [{ ...node, spkiPin: "SHA256:" + "A".repeat(43) }],
    });
    expect(await failureOf(control.release({ leaseId: "lease" }))).toMatchObject({
      reason: "transport",
    });
    expect(seen.map(({ authorization }) => authorization)).toEqual([null]);
  }, releaseSuccess);
});

// Kills: disabling CA verification or skipping server-name verification when the SPKI matches.
test("requires both certificate chain and server name", async () => {
  const response = { result: { data: { released: true } } };
  await withHttps(async (dir, node, seen) => {
    const { ca: _ca, ...untrusted } = node;
    const deps = createClientDependencies({ ...options(dir), nodes: [untrusted] });
    expect(
      await deps.control.release({ leaseId: "lease" }).catch((error: unknown) => error),
    ).toMatchObject({ reason: "transport" });
    expect(seen).toEqual([]);
  }, response);
  await withHttps(
    async (dir, node, seen) => {
      const deps = createClientDependencies({ ...options(dir), nodes: [node] });
      expect(
        await deps.control.release({ leaseId: "lease" }).catch((error: unknown) => error),
      ).toMatchObject({ reason: "transport" });
      expect(seen).toEqual([]);
    },
    response,
    "DNS:example.invalid",
  );
});

// Kills: classifying tRPC errors by HTTP status or top-level error code instead of error.data.code.
test.each([
  ["NOT_FOUND", "ContractMismatch"],
  ["UNAUTHORIZED", "client_error"],
  ["FORBIDDEN", "client_error"],
  ["BAD_REQUEST", "client_error"],
  ["INTERNAL_SERVER_ERROR", "transport"],
  ["UNKNOWN", "transport"],
  [null, "transport"],
])("maps tRPC %s to %s", async (code, reason) => {
  await withHttps(
    async (dir, node) => {
      const { control } = createClientDependencies({ ...options(dir), nodes: [node] });
      expect(
        await control.release({ leaseId: "lease" }).catch((error: unknown) => error),
      ).toMatchObject({ reason });
    },
    { error: { code: -32000, message: "not authoritative", data: { code } } },
  );
});
