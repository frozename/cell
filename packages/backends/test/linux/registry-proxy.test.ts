import { expect, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, Socket } from "node:net";
import { join } from "node:path";

import { type RegistryProxy, registryProxyPlan, startRegistryProxy } from "#linux-backend";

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
  readonly echo: { readonly port: number; stop(closeActiveConnections?: boolean): void };
  readonly http: { readonly url: URL };
  readonly proxy: RegistryProxy;
  readonly connectRequest: string;
  tunnelCount(): number;
  socket(): Promise<Socket>;
  exchange(request: string | Buffer): Promise<string>;
  clean(): Promise<void>;
}

async function fixture(
  knobs: Partial<ProxyOptions> = {},
  respond: () => Response | Promise<Response> = () => new Response("registry body"),
): Promise<Fixture> {
  const directory = await mkdtemp("/tmp/cfu-");
  const requests: RegistryObservation[] = [];
  let tunnels = 0;
  const echo = Bun.listen<string>({
    hostname: host,
    port: 0,
    socket: {
      open(socket) {
        socket.data = "";
        tunnels += 1;
      },
      data(socket, bytes) {
        socket.data = (socket.data + bytes.toString("latin1")).slice(-endHead.length);
        if (socket.data === endHead) socket.end(bytes);
        else socket.write(bytes);
      },
    },
  });
  const http = Bun.serve({
    hostname: host,
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers.toJSON(),
      });
      return respond();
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

// Kills: connect-default-port-broken (matching the raw authority against the allow set).
test("CONNECT matches an implicit HTTPS origin port without losing the destination port", () => {
  const origins = new Set(["https://registry.example"]);
  expect(registryProxyPlan("CONNECT registry.example:443 HTTP/1.1", origins)).toEqual({
    status: 200,
    destination: { host: "registry.example", port: 443 },
  });
  expect(registryProxyPlan("CONNECT registry.example:8443 HTTP/1.1", origins)).toEqual({
    status: 403,
  });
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

// Kills: half-closing the upstream write side before the registry sends its HTTP response.
test("an HTTP registry can hold its response for more than five seconds", async () => {
  const f = await fixture({}, async () => {
    await Bun.sleep(5_500);
    return new Response("held registry body");
  });
  try {
    const response = await f.exchange("GET " + f.http.url.href + "slow HTTP/1.1" + endHead);
    expect(response).toStartWith("HTTP/1.1 200 ");
    expect(response).toEndWith("held registry body");
    expect(f.requests).toHaveLength(1);
  } finally {
    await f.clean();
  }
}, 15_000);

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

// Kills: smuggle-forward (buffered or later client bytes reaching the HTTP upstream).
test("HTTP GET sends only the rewritten head to a raw registry", async () => {
  const directory = await mkdtemp("/tmp/cfu-");
  const response = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close" + endHead + "ok";
  const received: Buffer[] = [];
  const ready = Promise.withResolvers<() => void>();
  const registry = Bun.listen({
    hostname: host,
    port: 0,
    socket: {
      data(socket, bytes) {
        received.push(Buffer.from(bytes));
        if (Buffer.concat(received).includes(endHead)) {
          ready.resolve(() => {
            socket.end(response);
          });
        }
      },
    },
  });
  const authority = host + ":" + String(registry.port);
  const origin = "http://" + authority;
  let proxy: RegistryProxy | undefined;
  let client: Socket | undefined;
  try {
    proxy = await startRegistryProxy({
      socketPath: join(directory, "proxy.sock"),
      origins: [origin],
    });
    client = connect(proxy.socketPath);
    await once(client, "connect");
    client.write(
      "GET " +
        origin +
        "/a HTTP/1.1" +
        endHead +
        "POST /x HTTP/1.1\r\nHost: other.example" +
        endHead,
    );
    const sendResponse = await ready.promise;
    await Bun.sleep(50);
    client.write("later fixture bytes");
    await Bun.sleep(50);
    sendResponse();
    expect(await new Response(client).text()).toBe(response);
    expect(Buffer.concat(received).toString("latin1")).toBe(
      "GET /a HTTP/1.1\r\nHost: " + authority + "\r\nConnection: close" + endHead,
    );
  } finally {
    client?.destroy();
    await proxy?.stop();
    registry.stop(true);
    await rm(directory, { recursive: true, force: true });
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

// Kills: absolute-form-any-protocol, any-method-forwarded, and header-control-allowed.
test("an allowlisted origin does not authorize HTTPS absolute-form, writes or invalid headers", async () => {
  const f = await fixture();
  try {
    const authority = host + ":" + String(f.echo.port);
    for (const [head, code] of [
      ["GET https://" + authority + "/ HTTP/1.1", 403],
      ["PUT http://" + authority + "/ HTTP/1.1", 405],
      ["DELETE http://" + authority + "/ HTTP/1.1", 405],
      ["GET http://" + authority + "/ HTTP/1.1\r\nInvalid: a\x01b", 400],
      ["GET http://" + authority + "/ HTTP/1.1\r\nInvalid: a\x7fb", 400],
    ] as const) {
      expect(await f.exchange(head + endHead)).toStartWith("HTTP/1.1 " + String(code) + " ");
    }
    expect(f.tunnelCount()).toBe(0);
    expect(f.proxy.stats().denied).toBe(5);
  } finally {
    await f.clean();
  }
});

// Kills: upstream-failure-silent and upstream-failure-uncounted.
test("a refused upstream connection returns 502 and counts one failure", async () => {
  const f = await fixture();
  try {
    f.echo.stop(true);
    expect(await f.exchange(f.connectRequest)).toStartWith("HTTP/1.1 502 ");
    expect(f.proxy.stats()).toEqual({
      allowed: 0,
      denied: 1,
      upstreamFailures: 1,
      internalErrors: 0,
    });
  } finally {
    await f.clean();
  }
});

// Kills: no connect timeout, or a timeout reported as an internal proxy error.
test("a stalled upstream lookup hits the connect deadline", async () => {
  const f = await fixture({ origins: ["https://registry.example"], connectTimeoutMs: 50 });
  try {
    const client = await f.socket();
    let lookups = 0;
    const stall = spyOn(Socket.prototype, "connect").mockImplementationOnce(function (
      this: Socket,
    ) {
      stall.mockRestore();
      return this.connect({
        host: "registry.example",
        port: 443,
        lookup() {
          // Keep the real socket connecting without relying on an external resolver.
          lookups += 1;
        },
      });
    });
    try {
      client.write("CONNECT registry.example:443 HTTP/1.1" + endHead);
      expect(await new Response(client).text()).toStartWith("HTTP/1.1 502 ");
      expect(lookups).toBe(1);
      expect(f.proxy.stats()).toEqual({
        allowed: 0,
        denied: 1,
        upstreamFailures: 1,
        internalErrors: 0,
      });
    } finally {
      stall.mockRestore();
      client.destroy();
    }
  } finally {
    await f.clean();
  }
}, 2000);

// Kills: leaving idle tunnels open beyond the configured deadline.
test("the idle deadline closes an established tunnel", async () => {
  const f = await fixture({ idleTimeoutMs: 75 });
  try {
    const client = await f.socket();
    const closed = once(client, "close");
    client.write(f.connectRequest + "before idle");
    const first = await readThrough(client[Symbol.asyncIterator](), "before idle");
    expect(first).toBe("HTTP/1.1 200 Connection Established" + endHead + "before idle");
    await closed;
    expect(client.destroyed).toBe(true);
    expect(f.proxy.stats()).toEqual({
      allowed: 1,
      denied: 0,
      upstreamFailures: 0,
      internalErrors: 0,
    });
  } finally {
    await f.clean();
  }
}, 2000);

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
  const f = await fixture({ headTimeoutMs: 300 });
  try {
    const client = await f.socket();
    const chunks: Buffer[] = [];
    client.on("data", (chunk: Buffer) => chunks.push(chunk));
    const closed = new Promise<void>((resolve) =>
      client.once("close", () => {
        resolve();
      }),
    );
    const started = performance.now();
    client.write("GET ");
    // Trickle partial head bytes, stopping before the deadline so no write races the 408 close.
    let writes = 0;
    while (performance.now() - started < 270) {
      await Bun.sleep(30);
      if (performance.now() - started >= 270) break;
      client.write("a");
      writes += 1;
    }
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closed,
        new Promise<never>((_resolve, reject) => {
          guard = setTimeout(() => {
            reject(new Error("trickling extended the head deadline"));
          }, 1_000);
        }),
      ]);
    } finally {
      clearTimeout(guard);
      client.destroy();
    }
    const elapsed = performance.now() - started;
    expect(Buffer.concat(chunks).toString("latin1")).toStartWith("HTTP/1.1 408 ");
    expect(writes).toBeGreaterThan(5);
    // A deadline refreshed by each partial read would close at about 270 + 300 ms.
    expect(elapsed).toBeLessThan(450);
    expect(f.proxy.stats().denied).toBe(1);
    expect(f.requests).toEqual([]);
  } finally {
    await f.clean();
  }
});
