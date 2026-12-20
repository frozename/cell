# Linux backend: registry proxy, fetch unit and process runner

Static assurance record for the unix-socket registry proxy used by the network-less dependency fetch unit, and for the Podman process runner, in `packages/backends/src/linux/`.

## Source pins

Read at commit `c875fda7d84c98785b2aa982e46a214abcafd86b`. Blob ids are from `git rev-parse <commit>:<path>`.

- [registry-proxy-request.ts](../../packages/backends/src/linux/registry-proxy-request.ts): `f2ca9eae5cb4c2c9867ecac804a5c12323ee0977`
- [registry-proxy.ts](../../packages/backends/src/linux/registry-proxy.ts): `d25d23ebf01efea418c81e7cc7063b9ca34a3a42`
- [fetch-unit.ts](../../packages/backends/src/linux/fetch-unit.ts): `1620d51151136bfcc27098b16ce601217728e6f7`
- [process.ts](../../packages/backends/src/linux/process.ts): `b6cce5740debb28aae4f3b7b57761c2e84f2d28c`
- [dependency-helper-process.ts](../../packages/backends/src/linux/dependency-helper-process.ts): `c950206a067d248fed2a3a17fafa6b55ea350a24`
- [container.ts](../../packages/backends/src/linux/container.ts): `b16efcc1b26023001c32301b34e7b2dc718d655a`

`container.ts` is read only for the lease side of fetch cleanup (`removeFetchUnit`, `endFetch`, `removeOrphanFetchUnit`, `finishFetchRemoval`, `reclaimFetchResidue`).

## Method and limits

- Every statement below, including the lifecycle and cleanup ones, is a static reading of the pinned sources. Nothing was executed: no proxy, no Podman process, no tests, no measurements.
- Test links are illustrative selections. Each shows that the named property holds in the scenario the test runs. None is shown here to be sensitive to a particular branch.
- The record is not exhaustive. It states nothing about behavior it does not describe, and it does not assess behavior that depends on the runtime, the kernel or Podman.

## Request planning

Source: [registry-proxy-request.ts](../../packages/backends/src/linux/registry-proxy-request.ts). Illustrative tests: [registry-proxy.test.ts](../../packages/backends/test/linux/registry-proxy.test.ts) (the `CONNECT` origin test, the refusal tests, the header-filtering test), [registry-proxy-ows.test.ts](../../packages/backends/test/linux/registry-proxy-ows.test.ts) (value trimming; form feed and vertical tab rejected).

- `registryProxyPlan` returns a destination (and, for plain requests, the rebuilt request head) or a refusal status of 400, 403 or 405.
- The allow-list holds origins and is matched against the parsed URL's origin (scheme, host, port), never the path.
- `CONNECT` needs a `host:port` authority with a numeric port from 1 to 65535 and no userinfo (otherwise 400). The authority is parsed as an `https` URL, so only an allow-listed `https` origin is accepted (otherwise 403).
- A plain request must be a `GET` or `HEAD` in absolute-form (other methods and origin-form targets get 405). The scheme must be `http`, the authority must carry no userinfo, and the origin must be allow-listed (otherwise 403). A target that does not parse, or that contains `#` or a backslash, gets 400. The port is 80 when none is given.
- A plain request that declares a body gets 400: any `Transfer-Encoding`, or a `Content-Length` that is not all zeros.
- The request line must be `METHOD target HTTP/1.1` with a token method and no control characters. Header names must be tokens, and header values containing control characters other than tab are refused (all 400).
- The upstream request is rebuilt from the method, path and query, `HTTP/1.1`, `Host` from the parsed URL, the forwarded headers, then `Connection: close`. Not forwarded: `Authorization`, `Connection` and every header it names, `Content-Length`, `Host`, `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade` and any `Proxy-*` header. Forwarded names are lowercased and values are trimmed of leading and trailing spaces and tabs.

## Proxy lifecycle and bounds

Source: [registry-proxy.ts](../../packages/backends/src/linux/registry-proxy.ts). Illustrative tests: [registry-proxy.test.ts](../../packages/backends/test/linux/registry-proxy.test.ts) (one request per plain client socket, 408 for an incomplete head, 502 for a refused upstream, idle close, capacity and `stop()`), and [fetch-unit.test.ts](../../packages/backends/test/linux/fetch-unit.test.ts) (an internal proxy error answers 500 and makes a non-zero fetch exit `unavailable`).

- After a plain request's validated head, the proxy writes only the rebuilt head upstream, discards later client bytes and forwards no second request. For `CONNECT`, bytes buffered after the head and later traffic pass through the tunnel after the `200`.
- The request head is capped at 8 KiB (431). A NUL byte in an incomplete head gets 400.
- Defaults, each overridable by an option: head deadline 10 s (408), 128 concurrent connections (503), upstream connect 30 s (502), idle 120 s once connected, applied to both sockets. The fetch unit starts the proxy without overrides.
- The head deadline is armed once per connection and is not extended by incoming data.
- An upstream error before the connection is established returns 502 and is counted. After it, the client socket is destroyed and the failure is counted.
- Request routing is wrapped in a `try`/`catch`: an unexpected throw returns 500 and increments the internal-error count.
- `stop()` is memoized and retryable after a failure. It closes the listener, destroys every tracked socket and waits for their `close`. A connection accepted after `stop()` begins is destroyed.

## Local access to the proxy socket

Source: [fetch-unit.ts](../../packages/backends/src/linux/fetch-unit.ts). Illustrative test: [fetch-unit.test.ts](../../packages/backends/test/linux/fetch-unit.test.ts) (control root mode `0700`; per-fetch directory `0755`, files `0444`, socket `0666`).

- The control root is created with mode `0700`. Before each fetch the unit takes `lstat` of it and requires a directory owned by the service user with no group or other permission bits; otherwise the fetch ends as `unavailable`. The per-fetch directory has a random name beneath that root.
- The per-fetch directory is mode `0755`, its files are `0444`, and the socket is `0666`. The owner-only layer on this path is therefore the control root.
- A socket path longer than 100 bytes ends the fetch as `unavailable`.
- No live permission check was made. The superuser is out of scope.

## Process runner

Source: [process.ts](../../packages/backends/src/linux/process.ts), [dependency-helper-process.ts](../../packages/backends/src/linux/dependency-helper-process.ts). Illustrative tests, most of which reach the runner through the backend: [streaming.test.ts](../../packages/backends/test/linux/streaming.test.ts), [backend.test.ts](../../packages/backends/test/linux/backend.test.ts), [process-metrics.test.ts](../../packages/backends/test/process-metrics.test.ts), [helper-launcher.test.ts](../../packages/backends/test/linux/helper-launcher.test.ts).

- The command is an argument array passed to `Bun.spawn`, with no shell. An empty array or a non-absolute first element is rejected before launch. The child's environment is a copy of the request's `env` map.
- `metricsMarker` and `streamsClosedMarker` must match `^[A-Za-z0-9_:-]{1,128}$` before launch.
- Output is capped as chunks are read, by one budget shared across stdout and stderr (default 1 MiB). When it is reached, `outputLimitReached` is set and both output streams are closed. Tests: the combined-cap test in `streaming.test.ts` and the output-cap test in `backend.test.ts`.
- A child deadline exists only when `timeoutMs` is set. When it fires, the child is killed and the result is code 124 with `timedOut`. Tests: the timeout test in `streaming.test.ts` and the timeout case in `backend.test.ts`.
- After the child exits, the wait for both output streams to end is bounded at 250 ms. `streamsClosedByBound` is set when that first wait expires, or when stderr ended with the streams-closed marker. After the first wait expires, the outputs are closed and a second 250 ms wait follows. Test: the descendant-held-streams test in `process-metrics.test.ts` observes `streamsClosedByBound` with the marker configured.
- `runDependencyHelper` sets a 60 s deadline (300 s for `publish` and `verify`) and an output cap, and returns the `unavailable` exit code with empty output on a timeout, an output-limit hit or an abort. A helper identity change returns `unavailable` before any launch; the launcher test checks that case.

## Conditional cleanup

Static reading of the cleanup conditions in these paths. Where a condition cannot be proven, the lease is retired (a `slot must be retired` error) or the resource is left in place.

Process runner ([process.ts](../../packages/backends/src/linux/process.ts)):

- `afterExit` runs only when the caller supplies it and the deadline did not fire. `onBackendDeadline` runs only when supplied and the deadline fired. `onHostDrainBound` runs only when supplied, the streams did not end within the first 250 ms wait, and the deadline did not fire. With no callback, this file performs no cleanup.
- Each callback has a 3 s budget. A rejection or an expired budget raises an error whose message begins `slot must be retired: command cleanup could not be proven`, and the command's `exited` promise rejects.
- Illustrative tests: the bounded-cleanup retirement tests in `backend.test.ts` and the missing-cleanup-tooling test in [abort-cleanup.test.ts](../../packages/backends/test/linux/abort-cleanup.test.ts).

Fetch unit ([fetch-unit.ts](../../packages/backends/src/linux/fetch-unit.ts), [container.ts](../../packages/backends/src/linux/container.ts)):

- Proxy stop starts first, and the Podman removal does not wait for it.
- Before any removal, `finishFetchRemoval` waits for the create request to settle and then requires the create child's own exit (tracked through `trackExit`, not the synthetic timeout result) within 1 s. A timed-out create with no tracked exit, a rejected exit or an exit not seen in time retires the lease and throws, and no removal is attempted.
- Container removal counts as proven only when `container exists` exits 1 with empty output, no timeout, no truncation and no drain bound, and the removal of the unit's tmpfs volumes then reports success. Otherwise the lease is retired and `endFetch` throws.
- If removal is proven, the control directory is removed, but only after the proxy stop is proven within 1 s; otherwise the removal throws and the directory stays. Its removal stays registered and is retried on the next `ready()`.
- If removal is not proven, the fetch raises a retirement error and the staging and control removals are handed to the lease as a reclaim step. That step runs only after a later removal attempt (release or orphan sweep) proves removal. Until then both remain.
- If a reclaim step fails, the failure is logged, the step is requeued in `pendingFetchReclaims`, and the next orphan volume sweep retries it. The failure does not fail the removal that triggered it.
- If the driver's exit reports unproven scratch mounts, the lease is retired.
- Illustrative tests: [fetch-unit.test.ts](../../packages/backends/test/linux/fetch-unit.test.ts) (a create that survives termination keeps its binds until exit and removal; a stuck proxy close does not block a removal attempt; unproven scratch mounts retire the lease) and [fetch-lifecycle.test.ts](../../packages/backends/test/linux/fetch-lifecycle.test.ts) (unproven removal retires the lease and keeps the control and staging directories; a failed staging reclaim is retried by the next orphan sweep).

## Not covered

- Live behavior of the proxy and of Podman.
- Podman argument construction and container options.
- Code outside the files pinned above, including deadline scheduling and metrics handling in `@cell/executor`.
