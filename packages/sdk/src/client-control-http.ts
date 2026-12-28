import type { DeferReason } from "@cell/contract";

import { createHash, X509Certificate } from "node:crypto";
import { checkServerIdentity } from "node:tls";

import type { ClientNode } from "./client-dependencies.js";

import { DeferError } from "./client-api.js";
import { maxLineBytes, readCapped } from "./client-stream.js";
import { decodeReplyJson } from "./json.js";

/** Build the procedure URL, carrying a query input as percent-encoded JSON when given. */
export function procedureUrl(endpoint: string, procedure: string, input?: unknown): URL {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new DeferError("transport");
  }
  url.pathname = url.pathname.replace(/\/$/, "") + "/" + procedure;
  if (input !== undefined) url.search = "input=" + encodeURIComponent(JSON.stringify(input));
  return url;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/** Classify a plain tRPC error shape by its `data.code` string. */
export function errorReason(value: unknown): DeferReason {
  const { message, code: numericCode, data } = record(value) ?? {};
  if (typeof message !== "string" || typeof numericCode !== "number") return "transport";
  const { code } = record(data) ?? {};
  if (code === "NOT_FOUND") return "ContractMismatch";
  if (code === "UNAUTHORIZED" || code === "FORBIDDEN" || code === "BAD_REQUEST") {
    return "client_error";
  }
  return "transport";
}

export async function responseData(response: Response): Promise<unknown> {
  if (response.body === null) throw new DeferError("transport");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    await readCapped(response.body, maxLineBytes),
  );
  const envelope = record(decodeReplyJson(text));
  if (envelope === undefined) throw new DeferError("transport");
  if ("error" in envelope) {
    throw new DeferError("result" in envelope ? "transport" : errorReason(envelope["error"]));
  }
  const result = record(envelope["result"]);
  if (!response.ok || result === undefined || !("data" in result)) {
    throw new DeferError("transport");
  }
  return result["data"];
}

function pinnedTls(node: ClientNode, url: URL, approved: () => void): BunFetchRequestInitTLS {
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return {
    rejectUnauthorized: true,
    ...(node.ca === undefined ? {} : { ca: node.ca }),
    // Bun runs this on the request's connection before writing any HTTP bytes.
    // It replaces the default hostname check, so retain that check alongside the pin.
    checkServerIdentity(_name, cert): Error | undefined {
      try {
        const nameFailure = checkServerIdentity(hostname, cert);
        if (nameFailure !== undefined) return nameFailure;
        const spki = new X509Certificate(cert.raw).publicKey.export({
          format: "der",
          type: "spki",
        });
        const pin =
          "SHA256:" + createHash("sha256").update(spki).digest("base64").replace(/=+$/, "");
        if (pin !== node.spkiPin) return new Error("TLS pin mismatch");
        approved();
        return undefined;
      } catch {
        return new Error("TLS identity unavailable");
      }
    },
  };
}

type PinnedRequest = {
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
};

/** Send one request over a fresh connection whose leaf key matched the node's pin. */
export async function pinnedFetch(
  node: ClientNode,
  url: URL,
  request: PinnedRequest,
): Promise<Response> {
  if (!/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(node.spkiPin)) {
    throw new DeferError("transport");
  }
  const identity = { approved: false };
  const response = await fetch(url, {
    method: request.method,
    headers: { ...request.headers, Authorization: `Bearer ${node.bearer}` },
    ...(request.body === undefined ? {} : { body: request.body }),
    redirect: "error",
    proxy: false,
    keepalive: false,
    verbose: false,
    signal: request.signal,
    tls: pinnedTls(node, url, () => {
      identity.approved = true;
    }),
  });
  if (!identity.approved) {
    await response.body?.cancel();
    throw new DeferError("transport");
  }
  return response;
}

export function checked(
  schema: { safeParse(input: unknown): { success: boolean } },
  request: unknown,
): void {
  if (!schema.safeParse(request).success) throw new DeferError("client_error");
}

/** Map anything but an already classified failure to `transport`. */
export async function classified<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error: unknown) {
    if (error instanceof DeferError) throw error;
    throw new DeferError("transport");
  }
}
