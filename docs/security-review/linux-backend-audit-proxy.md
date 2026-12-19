# Linux rootless Podman backend: egress proxy and process runner audit

Scope: the unix-socket egress proxy used by the network-less dependency-fetch
sandbox, and the Podman process runner. Paths are relative to
`packages/backends/src/linux/`. Line numbers refer to the branch this document
was committed on.

Method: read the code, and ran `registryProxyPlan` (request parser and origin
matcher) directly on crafted request heads. No live proxy, socket or Podman
process was exercised, and no source was changed. Findings marked "by reading"
were not reproduced.

The operator allow-list is origin-level (scheme, host, port), not path-level.
Any path on an allowed origin is reachable by design.

## Findings

| #   | file:line                                                      | Sev | Scenario                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Suggested fix                                                                                                                                                                                                                                                 |
| --- | -------------------------------------------------------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `process.ts:259-260` (`finishStream`)                          | MED | After a timeout the runner sends SIGTERM and then runs `await input.done` with no bound. If the child ignores SIGTERM or is stuck in uninterruptible state, and stdin is larger than the pipe buffer (e.g. a large JSON body from `runDependencyHelper`), `input.write` never completes. `exited` then never resolves and the caller is wedged. `input.stop()` only cancels a `ReadableStream` reader, not a pending `write`. By reading.                                                                                                                                                         | Wrap `input.done` in `waitWithin(..., bound)`. Escalate to SIGKILL after a short grace. Close the stdin pipe or kill the child on timeout.                                                                                                                    |
| 2   | `process.ts:143-150`, `:166-168`, `:248-251`, `:272`           | MED | No process group and no SIGKILL. `Bun.spawn` is called without `detached`. `child.kill()` sends SIGTERM to the single podman pid. Descendants such as conmon and the container are not signalled. Podman forwards SIGTERM to the container (`--sig-proxy`), which sandboxed code can ignore. The second `kill()` at :272 is also SIGTERM. Containment relies entirely on the `onBackendDeadline` / `afterExit` callbacks (`podman kill` / `rm`) finishing within 3 s (:183, :288-296). When they fail, the code retires the slot, which is correct, but the podman client can still leak.         | Spawn in its own session or group and `kill(-pgid, SIGKILL)` after a grace period. Await `child.exited` after the kill with a bound. Keep the callbacks as the primary cleanup.                                                                               |
| 3   | `process.ts:247, 254-256`, `:19`                               | MED | `timeoutMs` is optional. With it unset, `finishStream` awaits `child.exited` forever, so a hung podman wedges the caller. `signal` is the only other bound. Every call site seen in a grep passes a timeout, but the type does not require it. By reading.                                                                                                                                                                                                                                                                                                                                        | Make `timeoutMs` required, or apply a default ceiling in `streamPodmanProcess`.                                                                                                                                                                               |
| 4   | `registry-proxy-request.ts:37`                                 | MED | The proxy shares the service event loop with other leases. The header-value trim `/^[ \t]+\|[ \t]+$/gu` is quadratic on interior whitespace runs. Measured: `A:` + `x` + 8000 spaces + `y` takes about 30 ms in Bun and in Node (head cap is 8 KiB). A sandbox looping this request, one per connection, holds the thread at near 100 % CPU, and the 128-connection cap does not limit it. Measured via `registryProxyPlan`.                                                                                                                                                                      | Trim with a manual index scan, or `value.trim()` after rejecting non-SP/HT whitespace. Also cap header count and line length (e.g. 64 headers, 4 KiB per line).                                                                                               |
| 5   | `registry-proxy.ts:182`, `registry-proxy-request.ts:53,104`    | LOW | DNS rebinding and SSRF to host-local addresses. The proxy matches on hostname string, then `connect({host})` resolves at connect time with no check of the resolved address. It runs in the host network namespace. If an allowed name resolves, now or later, to loopback, RFC1918 or link-local space (an attacker-influenced record or a misconfigured name), `CONNECT name:443` gives a raw TCP tunnel to that host-local service on the allowed port. `dependency-preparer.ts:12-23` restricts plain-http origins to loopback literals but does not restrict https hostnames or IP literals. | Resolve once with `dns.lookup({all:true})`, reject non-public addresses unless the allowed origin is an explicit loopback literal, and connect to the validated IP while keeping the name for SNI. Also reject private literals when building the allow-list. |
| 6   | `registry-proxy.ts:219-221`                                    | LOW | `CONNECT` is an opaque tunnel, so the origin check covers only the TCP destination. The sandbox can send any SNI or `Host` inside the TLS stream. If an allowed registry sits on shared CDN or anycast IPs, the sandbox can reach other tenants on that address (domain fronting). Request: `CONNECT reg.example:443`, then a ClientHello with a different SNI. Inherent to CONNECT.                                                                                                                                                                                                              | Document it as accepted risk. Or terminate TLS in the proxy and check SNI and `Host`, or pin the fetch client to a registry with a dedicated address.                                                                                                         |
| 7   | `registry-proxy.ts:194-206, 210, 221`                          | LOW | No response or request byte cap and no total lifetime. The idle timer (120 s) resets on any traffic. A `CONNECT` tunnel can move unlimited bytes and can be kept alive with 1 byte per under 120 s. The plain GET path has no cap on upstream response bytes. The service holds no buffer (pipes apply backpressure), so this is a bandwidth and slot issue. Bounded in practice by the fetch unit's overall timeout (`fetch-unit.ts:73`, default 600 s), after which the proxy is stopped.                                                                                                       | Add a per-connection byte budget and a max lifetime in the proxy. This avoids depending on the caller's timeout.                                                                                                                                              |
| 8   | `registry-proxy.ts:101-109, 125-168`                           | LOW | Connection cap is global and counts connections still in the head phase. 128 idle sockets each hold a slot for the full 10 s head timeout, so the sandbox can starve its own pulls. Self-DoS only. The head phase is otherwise sound: the timer is not reset by data, so slowloris is bounded.                                                                                                                                                                                                                                                                                                    | Optional: per-peer concurrency limit. Use a short head timeout once the first byte arrives. Re-open the slot sooner on timeout.                                                                                                                               |
| 9   | `registry-proxy.ts:194, 200`                                   | LOW | While the upstream connect is pending, the client socket is paused (:132), so its FIN is not observed. A client that connects and disconnects can hold an upstream connect attempt and a slot for up to 30 s. By reading, not reproduced.                                                                                                                                                                                                                                                                                                                                                         | After `detach`, keep an `end`/`close` handler. Destroy the upstream when the client goes away.                                                                                                                                                                |
| 10  | `registry-proxy.ts:182`                                        | LOW | Hostname connect uses `dns.lookup` (libuv threadpool under Node, so up to 128 concurrent slow lookups could starve it). Not verified for the Bun runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                         | Cap in-flight lookups or add a lookup timeout. Resolve before the connection slot is taken.                                                                                                                                                                   |
| 11  | `registry-proxy.ts:95`                                         | LOW | The proxy compares raw `options.origins` strings against `URL.origin`. It is correct only because `dependency-preparer.ts:23` normalises with `url.origin` first. A direct caller passing `https://Reg.example/` or `https://reg.example:443` silently never matches. This fails closed.                                                                                                                                                                                                                                                                                                          | Normalise the list inside `startRegistryProxy` and reject non-origin entries.                                                                                                                                                                                 |
| 12  | `fetch-unit.ts:225` (the chmod to `0o666` on the proxy socket) | LOW | The socket is world-connectable. The parent directory is `0o755` (:21), so any local host user can use the allow-listed egress. Needed for rootless uid mapping, and the impact is limited to the allow-list.                                                                                                                                                                                                                                                                                                                                                                                     | Use a dedicated group, or a mode-0700 directory plus fd passing or a bind of only that directory.                                                                                                                                                             |
| 13  | `process.ts:298-313`, `:409-417`, `:391-408`                   | LOW | Output cap is enforced while streaming (good), but reaching it does not stop the child. `closeOutputs` only stops enqueueing, and `drain` reads and discards the rest until EOF or timeout. A podman that floods stdout burns CPU for the whole timeout. `budget.count === cap` (:309) also flags `outputLimitReached` when the output is exactly the cap, so exactly 4096 bytes from the helper becomes "unavailable". The cap is shared between stdout and stderr, so a stderr flood can truncate stdout.                                                                                       | Kill the child when the cap is exceeded. Use `payload.byteLength > remaining` only. Use separate per-stream caps if the marker or stdout must survive.                                                                                                        |
| 14  | `process.ts:248-251`, `:375`                                   | LOW | `child.kill()` in a timer callback and `void child.exited.then(() => request.onExit?.())` have no try/catch. If either throws (a throwing `onExit`, or a `kill` error), the result is an uncaught exception or unhandled rejection in the service. Not reproduced, and Bun's `kill` on an exited process is expected not to throw.                                                                                                                                                                                                                                                                | Wrap both in try/catch. Use `.catch(() => undefined)` on the `onExit` chain.                                                                                                                                                                                  |
| 15  | `process.ts:109-118`                                           | LOW | `podmanFailure` embeds up to 4096 bytes of raw podman stderr in the Error message. Depending on callers this can reach logs or clients and may include host paths or image names.                                                                                                                                                                                                                                                                                                                                                                                                                 | Log stderr separately. Return a fixed message to callers.                                                                                                                                                                                                     |
| 16  | `registry-proxy.ts:46-56`, `:134-137`                          | LOW | Failure responses increment `denied` for timeouts and upstream failures. Stats can mislead during an incident.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Cosmetic: separate counters.                                                                                                                                                                                                                                  |

## Answers to the review questions

1. Origin matching. No bypass found. The allow-list decision and the connect
   target both come from the same WHATWG-parsed URL, so there is no
   check/use mismatch. Probes run through `registryProxyPlan`, using the
   allow-list `https://reg.example`, `https://reg.example:8443` and
   `http://127.0.0.1:4873`:
   - Case: `CONNECT REG.example:443` resolves to `reg.example` and is allowed.
     Correct, since it is the same host.
   - Trailing dot: `CONNECT reg.example.:443` is 403. For an IP literal,
     `http://127.0.0.1.:4873/` normalises to `127.0.0.1` and is allowed. That
     is the same address.
   - Alternate IPv4 spellings: `http://0x7f.1:4873/` normalises to
     `127.0.0.1`, and the destination is the normalised value. No bypass.
   - Percent-encoding: `reg%2eexample:443` decodes to the allowed host and the
     destination is the decoded name.
   - Ports: `reg.example:00443` is 443. `:80` is 403 and `:8443` matches only
     because it is listed. Ports 0 and over 65535 give 400.
   - Userinfo: `http://evil@127.0.0.1:4873/` and `http://127.0.0.1:4873@evil/`
     both give 403 (the authority is scanned for `@` before parsing).
   - Absolute-form versus origin-form: origin-form (`GET /x`) is 405. Only
     `http://` absolute-form is accepted, and `https://` absolute-form is 403.
   - `Host` header: dropped and replaced with the parsed URL's host
     (`registry-proxy-request.ts:56-80`), so a mismatched `Host: evil` has no
     effect.
   - Path traversal: `/a/../b` is normalised to `/b`. A path allow-list does
     not exist, so only the origin is enforced.
   - Redirects: not followed by the proxy. A client-side redirect issues a new
     request that is checked again.
   - `CONNECT` is https-origin only (scheme is forced to `https`). Plain
     origins are not reachable through it. See findings 5 and 6 for the
     residual DNS and SNI/Host gaps.
   - Smuggling: `GET`/`HEAD` only. Any `Transfer-Encoding` or non-zero
     `Content-Length` is 400. Bare LF, CR, NUL and other control characters in
     the request line or header values are 400. Obs-fold and invalid header
     names are 400. Hop-by-hop and `Proxy-*` headers are dropped. The upstream
     request is rebuilt and sent with `Connection: close`. Bytes after the head
     are discarded (`registry-proxy.ts:216`), so pipelined requests never reach
     upstream.
2. Resource limits. The head is capped at 8 KiB, which also bounds header count
   and size. The head timeout is a fixed 10 s from accept (not reset by data).
   The connection cap is 128, the connect timeout is 30 s and the idle timeout
   is 120 s. Buffering is bounded by pipe backpressure. Gaps: findings 4, 7, 8,
   9 and 10.
3. Crash safety. Parsing is inside `try/catch` (`registry-proxy.ts:171-178`).
   Throws such as a missing `URL.parse` or a bad port become a 500 and bump
   `internalErrors`. Client, upstream and server sockets all have `error`
   handlers. I found no input that crashes the process. Residual risk is in the
   process runner (finding 14).
4. Process runner. Argv is passed as an array (no shell), the first element
   must be absolute, and the environment is explicit. Timeouts are enforced
   against the single podman pid, not the process group (finding 2), and are
   not guaranteed to wedge-proof the caller (findings 1 and 3). Output is
   capped while streaming (finding 13 for the caveats).

## What looked fine

- Origin check and connect target derive from one parsed URL; no mismatch.
- Request is re-serialised from parsed parts; client bytes are never forwarded
  verbatim. No response-splitting vector.
- Strict head parser: HTTP/1.1 only, token-checked method and header names,
  control characters rejected, 8 KiB cap with correct delimiter handling across
  chunks.
- Fixed head deadline (not sliding), so slowloris on the head is bounded.
- Backpressure through `pipe`, so the service buffers little per connection.
- `stop()` destroys all tracked sockets and awaits their close.
- Runner: no shell, absolute binary path, explicit env, stdout and stderr
  capped while streaming, fail-closed in `runDependencyHelper` on timeout or
  cap, bounded cleanup (3 s) and drain (250 ms) windows, and slot retirement
  when cleanup cannot be proven.

## Not covered

- Live behaviour: no proxy or Podman process was run. The proxy findings are
  from code reading plus parser probes.
- Construction of the Podman argv for the fetch unit and the container
  options (network mode, capabilities, mounts); `container.ts`,
  `fetch-unit.ts` beyond the proxy start, and `helper-launcher.ts`.
- `scheduleDeadline` and `systemClock` in `@cell/executor`, `MetricsTail`
  (`metrics.ts`) and the exit-marker handling.
- `dependency-helper.ts`, `dependency-inputs.ts` and who bounds the size of
  `options.body`.
- Call sites of `runPodmanProcess` and `streamPodmanProcess` other than a
  grep for `timeoutMs`.
- Runtime differences between Bun and Node for socket timeouts, DNS lookups
  and `kill` semantics.
- The existing test suite (`test/linux/registry-proxy.test.ts`).
