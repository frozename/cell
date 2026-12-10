import type { Socket } from "node:net";

import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";

import { type RegistryProxy, startRegistryProxy } from "#linux-backend";

type ProxyOptions = Parameters<typeof startRegistryProxy>[0];
const endHead = "\r\n\r\n";
const host = "127.0.0.1";

interface RegistryObservation {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
}

interface Fixture {
  readonly requests: RegistryObservation[];
  readonly echo: { readonly port: number };
  readonly http: { readonly url: URL };
  readonly proxy: RegistryProxy;
  readonly connectRequest: string;
  tunnelCount(): number;
  socket(): Promise<Socket>;
  exchange(request: string | Buffer): Promise<string>;
  clean(): Promise<void>;
}

async function fixture(knobs: Partial<ProxyOptions> = {}): Promise<Fixture> {
  const directory = await mkdtemp("/tmp/cfu-");
  const requests: RegistryObservation[] = [];
  let tunnels = 0;
  const echo = Bun.listen({
    hostname: host,
    port: 0,
    socket: {
      open() {
        tunnels += 1;
      },
      data(socket, bytes) {
        socket.write(bytes);
      },
    },
  });
  const http = Bun.serve({
    hostname: host,
    port: 0,
    fetch(request) {
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers.toJSON(),
      });
      return new Response("registry body");
    },
  });
  const connectRequest = "CONNECT " + host + ":" + String(echo.port) + " HTTP/1.1" + endHead;
  const proxy = await startRegistryProxy({
    socketPath: join(directory, "proxy.sock"),
    origins: [
      "https://" + host + ":" + String(echo.port),
      "http://" + host + ":" + String(echo.port),
      http.url.origin,
    ],
    ...knobs,
  });
  const socket = async (): Promise<Socket> => {
    const client = connect(proxy.socketPath);
    await once(client, "connect");
    return client;
  };
  const exchange = async (request: string | Buffer): Promise<string> => {
    const client = await socket();
    client.write(request);
    return await new Response(client).text();
  };
  const clean = async (): Promise<void> => {
    await proxy.stop();
    echo.stop(true);
    await http.stop(true);
    await rm(directory, { recursive: true, force: true });
  };
  return {
    requests,
    tunnelCount: (): number => tunnels,
    echo,
    http,
    proxy,
    connectRequest,
    socket,
    exchange,
    clean,
  };
}

async function readThrough(
  iterator: AsyncIterator<Buffer>,
  marker: string,
  initial = "",
): Promise<string> {
  let response = initial;
  while (!response.includes(marker)) {
    const part = await iterator.next();
    if (part.done === true) throw new Error("socket closed before receiving marker");
    response += part.value.toString();
  }
  return response;
}

// Kills: not establishing the tunnel or dropping pipelined bytes.
test("CONNECT forwards buffered bytes and subsequent traffic in both directions", async () => {
  const f = await fixture();
  try {
    const client = await f.socket();
    const incoming = client[Symbol.asyncIterator]();
    client.write(f.connectRequest + "in the first packet");
    const first = await readThrough(incoming, "in the first packet");
    expect(first).toBe("HTTP/1.1 200 Connection Established" + endHead + "in the first packet");
    client.write("later bytes");
    expect(await readThrough(incoming, "later bytes")).toBe("later bytes");
    expect(f.tunnelCount()).toBe(1);
    expect(f.proxy.stats()).toEqual({
      allowed: 1,
      denied: 0,
      upstreamFailures: 0,
      internalErrors: 0,
    });
    client.destroy();
  } finally {
    await f.clean();
  }
});

// Kills: host-only, resolved-address or protocol-agnostic origin matching.
test("CONNECT permits exactly the configured HTTPS origin with an explicit port", async () => {
  const f = await fixture();
  try {
    const port = String(f.echo.port);
    const wrongPort = f.echo.port === 1 ? 2 : 1;
    for (const [authority, expected] of [
      [host + ":" + String(wrongPort), 403],
      ["localhost:" + port, 403],
      ["127.0.0.2:" + port, 403],
      [host, 400],
      ["person@" + host + ":" + port, 400],
      [f.http.url.host, 403],
      [host + ":65536", 400],
    ] as const) {
      const response = await f.exchange("CONNECT " + authority + " HTTP/1.1" + endHead);
      expect(response).toStartWith("HTTP/1.1 " + String(expected) + " ");
    }
    expect(f.tunnelCount()).toBe(0);
    expect(f.requests).toEqual([]);
    expect(f.proxy.stats().denied).toBe(7);
  } finally {
    await f.clean();
  }
});

// Kills: forwarding absolute URIs, proxy or credential headers.
test("HTTP GET reaches the registry in origin form without credential or hop headers", async () => {
  const f = await fixture();
  try {
    const url = f.http.url.href + "a/-/a-1.0.0.tgz?fixture=yes";
    const response = await f.exchange(
      "GET " +
        url +
        " HTTP/1.1\r\nHost: ignored.example\r\nProxy-Authorization: fixture\r\n" +
        "Authorization: fixture\r\nConnection: keep-alive, x-hop\r\nX-Hop: fixture\r\nAccept: */*" +
        endHead,
    );
    expect(response).toStartWith("HTTP/1.1 200 ");
    expect(response).toEndWith("registry body");
    expect(f.requests).toHaveLength(1);
    const [request] = f.requests;
    expect(request?.method).toBe("GET");
    expect(request?.url).toBe(url);
    expect(request?.headers).toEqual({ host: f.http.url.host, connection: "close", accept: "*/*" });
    const echoAuthority = host + ":" + String(f.echo.port);
    const wire = await f.exchange("HEAD http://" + echoAuthority + "/a?q=yes HTTP/1.1" + endHead);
    expect(wire).toBe(
      "HEAD /a?q=yes HTTP/1.1\r\nHost: " + echoAuthority + "\r\nConnection: close" + endHead,
    );
  } finally {
    await f.clean();
  }
});

// Kills: keep-alive request smuggling past the origin check.
test("only one HTTP request per client socket is forwarded", async () => {
  const f = await fixture();
  try {
    const request = "GET " + f.http.url.href + "alpha HTTP/1.1" + endHead;
    expect(await f.exchange(request + request)).toEndWith("registry body");
    expect(f.requests).toHaveLength(1);
    expect(f.proxy.stats().allowed).toBe(1);
  } finally {
    await f.clean();
  }
});

// Kills: permissive parsing of non-registry egress.
test("unsupported targets, request bodies and invalid heads never connect upstream", async () => {
  const f = await fixture();
  try {
    const get = "GET " + f.http.url.href + " HTTP/1.1";
    for (const [head, expected] of [
      ["GET http://registry.example/foo HTTP/1.1", 403],
      ["GET https://" + f.http.url.host + "/ HTTP/1.1", 403],
      ["POST " + f.http.url.href + " HTTP/1.1", 405],
      [get + "\r\nContent-Length: 5", 400],
      [get + "\r\nTransfer-Encoding: chunked", 400],
      ["GET / HTTP/1.1", 405],
      [get + "\r\nX-Large: " + "a".repeat(9 * 1024), 431],
      [Buffer.from([0, 1, 128, 13, 10, 13, 10]), 400],
      [get + "\r\ninvalid header", 400],
    ] as const) {
      const response = await f.exchange(typeof head === "string" ? head + endHead : head);
      expect(response).toStartWith("HTTP/1.1 " + String(expected) + " ");
      expect(response).toEndWith("Content-Length: 0\r\nConnection: close" + endHead);
    }
    expect(f.requests).toEqual([]);
    expect(f.tunnelCount()).toBe(0);
    expect(f.proxy.stats().denied).toBe(9);
  } finally {
    await f.clean();
  }
});

// Kills: unbounded or surviving egress after the fill.
test("capacity denies a third client and stop closes clients and the listener", async () => {
  const f = await fixture({ maxConnections: 2 });
  try {
    const tunnel = await f.socket();
    tunnel.write(f.connectRequest);
    const first = await readThrough(tunnel[Symbol.asyncIterator](), endHead);
    expect(first).toStartWith("HTTP/1.1 200 ");
    const partial = await f.socket();
    partial.write("GET ");
    expect(await new Response(await f.socket()).text()).toStartWith("HTTP/1.1 503 ");
    const closed = Promise.all([once(tunnel, "close"), once(partial, "close")]);
    tunnel.resume();
    partial.resume();
    await f.proxy.stop();
    await closed;
    const rejected = connect(f.proxy.socketPath);
    const errors: unknown[] = await once(rejected, "error");
    const [error] = errors;
    expect(error).toBeInstanceOf(Error);
    expect(f.proxy.stats().denied).toBe(1);
  } finally {
    await f.clean();
  }
});

// Kills: resetting the request-head deadline on every partial read.
test("an incomplete request receives 408 without an upstream connection", async () => {
  const f = await fixture({ headTimeoutMs: 50 });
  try {
    expect(await f.exchange("GET ")).toStartWith("HTTP/1.1 408 ");
    expect(f.proxy.stats().denied).toBe(1);
    expect(f.requests).toEqual([]);
  } finally {
    await f.clean();
  }
});
