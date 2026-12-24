import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { ClientNode } from "../src/index.js";

import { inTemp, runTool } from "./concrete-fixtures.js";

export type SeenRequest = {
  readonly path: string;
  readonly input: string | null;
  readonly method: string;
  readonly authorization: string | null;
  readonly accept: string | null;
  readonly lastEventId: string | null;
};

export type Handler = (request: Request, index: number) => Response | Promise<Response>;

/** Serve a pinned HTTPS fixture on 127.0.0.1 and hand the run a node pointed at its tRPC mount. */
export async function withControlServer(
  handler: Handler,
  run: (node: ClientNode, seen: readonly SeenRequest[]) => Promise<void>,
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
    const seen: SeenRequest[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: await readFile(key), cert: ca },
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        seen.push({
          path: url.pathname,
          input: url.searchParams.get("input"),
          method: request.method,
          authorization: request.headers.get("authorization"),
          accept: request.headers.get("accept"),
          lastEventId: request.headers.get("last-event-id"),
        });
        return await handler(request, seen.length - 1);
      },
    });
    try {
      await run(
        { endpoint: new URL("/trpc", server.url).href, bearer: "fixture", spkiPin, ca },
        seen,
      );
    } finally {
      await server.stop(true);
    }
  });
}

export function trpcData(data: unknown): Response {
  return Response.json({ result: { data } });
}

export function trpcError(code: string): Response {
  return Response.json(
    { error: { message: "fixture", code: -32000, data: { code } } },
    { status: 400 },
  );
}

type Frame = { event?: string; id?: string; data: string };

export function frame({ event, id, data }: Frame): string {
  return (
    (event === undefined ? "" : `event: ${event}\n`) +
    (id === undefined ? "" : `id: ${id}\n`) +
    data
      .split("\n")
      .map((line) => `data: ${line}\n`)
      .join("") +
    "\n"
  );
}

export const connected = frame({ event: "connected", data: "{}" });
export const ended = frame({ event: "return", data: "" });

/** A text/event-stream reply that writes each chunk in turn and closes unless held open. */
export function sse(chunks: readonly string[], hold?: AbortSignal): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(stream): Promise<void> {
        for (const chunk of chunks) stream.enqueue(encoder.encode(chunk));
        if (hold !== undefined) {
          await new Promise<void>((resolve) => {
            hold.addEventListener("abort", () => {
              resolve();
            });
          });
        }
        stream.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
