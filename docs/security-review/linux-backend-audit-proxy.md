# Linux rootless Podman backend: egress proxy and process runner review notes

Scope: the unix-socket egress proxy used by the network-less dependency-fetch
sandbox and the Podman process runner, in `packages/backends/src/linux/`.

## Reviewed revision

`627272f279b0dc88c679de19395b300c354a078a`. This is the `origin/main` ref of the
local clone when the notes were written. The ref was not refreshed from the
remote.

## Method and limits

- Static reading of the code at the revision above. Nothing was executed: no
  proxy, no Podman process, no tests and no measurements.
- This document records only properties confirmed by reading that revision. It
  is not an inventory of everything the review observed. Observations that are
  not yet resolved are handled outside this document and are intentionally not
  listed here. Do not read the absence of an item as a clean result.
- Behaviour that depends on the runtime, the kernel or Podman was not checked.

## Properties confirmed by reading

### Request parsing and origin matching

Files: `registry-proxy-request.ts`, `registry-proxy.ts`.

- The allow-list decision and the connect destination are derived from the same
  parsed URL for both request kinds, so the checked origin and the dialled
  origin cannot differ.
- The allow-list is origin-level (scheme, host, port), not path-level, by
  design.
- `CONNECT` is accepted only for `https` origins on the allow-list. Plain
  requests are accepted only as absolute-form `http://` `GET` or `HEAD`. Other
  methods and origin-form targets are refused.
- Userinfo in the request target is refused.
- Plain requests that declare a body (`Transfer-Encoding` or a non-zero
  `Content-Length`) are refused.
- Control characters in the request line and in header values are refused.
  Header names must be valid tokens.
- The upstream request is rebuilt from parsed parts rather than forwarded
  verbatim. The client's `Host`, `Authorization`, `Proxy-*` and hop-by-hop
  headers are not forwarded, `Host` is set from the parsed URL, and the request
  is sent with `Connection: close`. Bytes after the validated head of a plain
  request are discarded.

### Proxy lifecycle and bounds

File: `registry-proxy.ts`.

- The request head size, the time allowed to deliver the head, the number of
  concurrent connections, the upstream connect time and the idle time each have
  a default bound.
- The head deadline is armed once per connection and is not extended by
  incoming data.
- Request routing is wrapped so that an unexpected throw produces a 500 and an
  internal-error count instead of escaping.
- Client and upstream sockets have error handlers. `stop()` closes the listener,
  destroys every tracked socket and waits for them to close. Connections
  accepted after `stop()` begins are destroyed.

### Local access to the proxy socket

File: `fetch-unit.ts`.

- The control root that holds every per-fetch directory is created private.
  Before each fetch the unit requires it to be a directory owned by the service
  user with no group or other permission bits, and refuses the fetch otherwise.
  The per-fetch directory and socket sit beneath that root.
- Limit: this is a reading of the code, with no live permission check. The
  superuser is out of scope.

### Process runner

File: `process.ts`, with `dependency-helper-process.ts` for the helper caller.

- The command is an argument array with no shell. The first element must be an
  absolute path, and the child receives only the environment the caller passes.
- Output markers are validated against a fixed pattern before launch.
- Output is capped while it streams, not after it has been collected.
- Backend cleanup after an exit or a timeout runs under a fixed time budget. If
  cleanup cannot be proven within it, the runner raises an error that marks the
  slot for retirement.
- The wait for output streams to end after the child exits is bounded.
- The dependency helper caller treats a timeout, an output-limit hit or an abort
  as unavailable.

## Not covered

- Live behaviour of the proxy and of Podman, including differences between
  runtimes for sockets, DNS lookups and process signalling.
- Podman argument construction and container options for the fetch unit
  (network mode, capabilities, mounts) and the helper launcher.
- Deadline scheduling in `@cell/executor`, metrics and exit-marker handling.
- Dependency helper inputs and who bounds the size of request bodies.
- All call sites of the process-runner entry points.
- The existing proxy tests.
