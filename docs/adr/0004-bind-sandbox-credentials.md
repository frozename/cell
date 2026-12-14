# 0004. Bind sandbox credentials to their node and audience

- Status: accepted; supersedes 0003 in part
- Date: 2026-12-08
- Accepted: 2026-12-14

## Context

The v1 contract separates lease management over tRPC from workspace operations and execution over SSH. A job uses several SSH verbs on one lease. A credential copied to another node, reused as a different credential, or presented after release must not grant access. Renewal must work without making signed expiry advisory. The workspace, including repository metadata, can be modified by the processes in a lease and is outside the node's trust boundary.

## Decision

This decision narrows [ADR 0003](0003-darwin-native-runs-check-and-build-only.md) for v1. `linux-guest` allows only `terminal` and `agent`, with `agent` reserved and not offered in v1. The `eval`, `service` and `scratch` kinds are Linux-container only. The `darwin-native` restriction to `check` and `build`, with no argv-based exception, is unchanged.

- Use distinct audiences for sandbox control and sandbox execution. Require the exact node and an explicit verb grant on both credentials. Control tokens expire within 900 seconds of issuance and act only for the authenticated client. They never grant operator rights or SSH access.
- Require server-authenticated HTTPS with a per-node TLS public-key pin and the bearer in the `Authorization` header, including on the HTTPS server-sent event subscription. Pin the SSH server's host key from the authenticated control channel.
- Use a dedicated per-node HMAC-SHA256 exec key. Require the client's SSH authorized key with `restrict`, `from=` and a forced command on a dedicated data-plane account, and a live lease matching the token, including client, kind, class and workspace. Each `authorized_keys` forced command fixes one client ID. Match it to both the token and the lease owner on every data-plane call, never inferring it from request or environment values.
- Keep every credential out of logs, argv, child stdin and environment, and the workspace. Do not log or trace bearer headers, token-bearing acquire or renewal responses, or the SSH request header carrying the exec token. On every flavour only the node service identity may read the exec HMAC key, control-credential verification keys, TLS and SSH host private keys, issuer configuration, lease store and operator bearer. No sandbox identity may read them. On `darwin-native`, Seatbelt denies file reads outside the toolchain, the slot workspace, the slot's temporary directory and the read-only dependency tree.
- Generate unpredictable lease IDs with at least 128 bits of cryptographic randomness. Never reuse a lease ID under the same exec key. If non-reuse cannot be maintained across restart, rotate the key and stop accepting the old key before issuing leases. No separate token generation claim is needed.
- `sandbox.renew` returns a replacement token with the renewed expiry, within the class's absolute lifetime. Old tokens can race with the renewal response only until their own expiry, and only while the lease is still active. Release, expiry and preemption end access and kill all lease processes, including descendants outside the original process group. For `check` and `build`, kill all remaining lease processes on execution completion or timeout before the result trailer.
- Use handle-relative no-follow path resolution or operate inside the lease as the sandbox identity. Neither tar extraction nor GC follows links on creation or deletion. Treat `.git` and `node_modules` as node-managed paths. Reject entries at or below them from workspace imports, and do not allow `fs` to write them. Keep GC behind a separate live grant and limit it to the caller's eligible unleased workspaces.
- Generate Git exports only inside the lease as the sandbox identity. Check object integrity on read, ignore system, global and repository Git config, and disable hooks, fsmonitor and external transformations. The host never runs Git against sandbox-writable repository metadata for export.
- Scope workspace reuse by client and kind. Offline prepare may run in lease isolation with trusted settings. Kill all processes in the lease's isolation unit before any network-enabled step, including every process under the per-slot identity on `darwin-native`. Run a permitted cold registry fetch in a separate short-lived unit with no lease processes or workspace write access. Keep node-managed dependency trees non-writable to the sandbox identity during `exec`, `run` and `attach`, using read-only mounts or a Seatbelt write deny on `darwin-native`.
- Require dedicated identities and Seatbelt profiles per `darwin-native` slot. Reserve disjoint loopback port ranges and allow each slot to bind or connect only to localhost ports in its own range. Deny all other network, and do not allow host services to bind in those ranges. Derive preemptibility from kind and cap priority by client. Reserve `open` in v1, give scratch runtime network `none`, and keep brokered and service kinds unavailable until their interfaces can be specified.
- On every flavour, no lease process or writable state outside the lease's own retained workspace may survive into the next lease in the same slot, container or VM.
- Reserve runner status lines for the node. On both streams the CLI prefixes one ASCII space to child lines starting with `llamactl sandbox: `, `sandbox-exec: `, `testhost-run: ` or `testhost-exec: `. Once execution may have begun, only transport failure or preemption permits one flag-gated retry on another node.

## Consequences

Issuers must mint separate node-scoped control credentials and provision TLS trust before use. Clients keep the returned token in memory and replace it after renewal. Nodes need live lease state and cannot authorize execution from a valid MAC alone. Lost renewal replies do not revoke an otherwise valid old token. Long-running operations remain bounded by the current lease and their own timeout. The runtime must enforce the workspace boundary even when no foreground command is running. Nodes may reassign a slot only after a successful reset and must retire it if the reset fails.

## Alternatives considered

- A fleet-wide bearer for both planes is simpler, but one credential would authorize more operations and nodes than a job needs.
- A single-use exec token would require redistributing credentials between the verbs of one job without removing the need to validate lease liveness.
- Letting renewal extend the validity of existing token bytes would make signed expiry unreliable. Revoking the previous token immediately would break in-flight requests and recovery from a lost renewal reply.
- Host-side Git export with all configuration and execution hooks disabled was considered. In-lease export keeps sandbox-written Git metadata outside the host process's trust boundary even if Git adds another configuration-driven feature.

The wire claims and verification rules are in [Sandbox contract v1](../contracts/sandbox-v1.md).
