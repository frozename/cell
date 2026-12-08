# 0004. Bind sandbox credentials to their node and audience

- Status: accepted
- Date: 2026-12-08

## Context

The v1 contract separates lease management over tRPC from workspace operations and execution over SSH. A job uses several SSH verbs on one lease. A credential copied to another node, reused as a different credential, or presented after release must not grant access. Renewal must work without making signed expiry advisory.

## Decision

- Use distinct audiences for sandbox control and sandbox execution. Require the exact node and an explicit verb grant on both credentials. Control tokens expire within 900 seconds of issuance and act only for the authenticated client. They never grant operator rights or SSH access.
- Use a dedicated per-node HMAC-SHA256 exec key. Require the client's authorized forced-command SSH key and a live lease matching the token, including client, kind, class and workspace. Check both on every data-plane call. No token reaches a child process or logs.
- `sandbox.renew` returns a replacement token with the renewed expiry, within the class's absolute lifetime. Old tokens can race with the renewal response only until their own expiry, and only while the lease is still active. Release, expiry and preemption end access and kill the lease's processes.
- Keep GC behind a separate live grant and limit it to the caller's eligible unleased workspaces. Reserve runner status lines for the node so child output cannot manufacture a timeout or refusal.

## Consequences

Issuers must mint separate node-scoped control credentials. Clients keep the returned token in memory and replace it after renewal. Nodes need live lease state and cannot authorize execution from a valid MAC alone. Lost renewal replies do not revoke an otherwise valid old token. Long-running operations remain bounded by the current lease and their own timeout.

## Alternatives considered

- A fleet-wide bearer for both planes is simpler, but one credential would authorize more operations and nodes than a job needs.
- A single-use exec token would require redistributing credentials between the verbs of one job without removing the need to validate lease liveness.
- Letting renewal extend the validity of existing token bytes would make signed expiry unreliable. Revoking the previous token immediately would break in-flight requests and recovery from a lost renewal reply.

The wire claims and verification rules are in [Sandbox contract v1](../contracts/sandbox-v1.md).
