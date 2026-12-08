# 0004. Bind sandbox credentials to their node and audience

- Status: accepted
- Date: 2026-12-08

## Context

The v1 contract separates lease management over tRPC from workspace operations and execution over SSH. A job uses several SSH verbs on one lease. A credential copied to another node, reused as a different credential, or presented after release must not grant access. Renewal must work without making signed expiry advisory. The workspace, including repository metadata, can be modified by the processes in a lease and is outside the node's trust boundary.

## Decision

- Use distinct audiences for sandbox control and sandbox execution. Require the exact node and an explicit verb grant on both credentials. Control tokens expire within 900 seconds of issuance and act only for the authenticated client. They never grant operator rights or SSH access.
- Require server-authenticated HTTPS with a per-node TLS public-key pin and the bearer in the `Authorization` header, including on the HTTPS server-sent event subscription. Pin the SSH server's host key from the authenticated control channel.
- Use a dedicated per-node HMAC-SHA256 exec key. Require the client's SSH authorized key with `restrict`, `from=` and a forced command on a dedicated data-plane account, and a live lease matching the token, including client, kind, class and workspace. Check both on every data-plane call. No token reaches a child process or logs.
- Generate unpredictable lease IDs with at least 128 bits of cryptographic randomness. Never reuse a lease ID under the same exec key. If non-reuse cannot be maintained across restart, rotate the key and stop accepting the old key before issuing leases. No separate token generation claim is needed.
- `sandbox.renew` returns a replacement token with the renewed expiry, within the class's absolute lifetime. Old tokens can race with the renewal response only until their own expiry, and only while the lease is still active. Release, expiry and preemption end access and kill the lease's processes.
- Use handle-relative no-follow path resolution or operate inside the lease as the sandbox identity. Neither tar extraction nor GC follows links on creation or deletion. Keep GC behind a separate live grant and limit it to the caller's eligible unleased workspaces. `fs` cannot write `.git`.
- Generate Git exports only inside the lease as the sandbox identity. Check object integrity on read, ignore system, global and repository Git config, and disable hooks, fsmonitor and external transformations. The host never runs Git against sandbox-writable repository metadata for export.
- Scope workspace reuse by client and kind. Prepare inside isolation with trusted settings and mount node-managed dependencies read-only for execution. Require per-slot isolation for `darwin-native`, derive preemptibility from kind and cap priority by client. Approved `open` egress is restricted to public destinations. Keep brokered and service kinds unavailable until their interfaces can be specified, and do not widen the `eval`, `service` or `scratch` flavour policy to Linux guests in v1.
- Reserve runner status lines for the node. The CLI prefixes one ASCII space to child lines starting with a reserved CLI marker prefix on either stream. Once execution may have begun, only transport failure or preemption permits one flag-gated retry on another node.

## Consequences

Issuers must mint separate node-scoped control credentials and provision TLS trust before use. Clients keep the returned token in memory and replace it after renewal. Nodes need live lease state and cannot authorize execution from a valid MAC alone. Lost renewal replies do not revoke an otherwise valid old token. Long-running operations remain bounded by the current lease and their own timeout. The runtime must enforce the workspace boundary even when no foreground command is running.

## Alternatives considered

- A fleet-wide bearer for both planes is simpler, but one credential would authorize more operations and nodes than a job needs.
- A single-use exec token would require redistributing credentials between the verbs of one job without removing the need to validate lease liveness.
- Letting renewal extend the validity of existing token bytes would make signed expiry unreliable. Revoking the previous token immediately would break in-flight requests and recovery from a lost renewal reply.
- Host-side Git export with all configuration and execution hooks disabled was considered. In-lease export keeps sandbox-written Git metadata outside the host process's trust boundary even if Git adds another configuration-driven feature.

The wire claims and verification rules are in [Sandbox contract v1](../contracts/sandbox-v1.md).
