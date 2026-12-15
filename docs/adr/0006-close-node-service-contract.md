# 0006. Close the v1 node service contract

- Status: accepted
- Date: 2026-12-09
- Accepted: 2026-12-14
- Note: the standalone single-host custody exception is not implemented; `@cell/standalone` does not exist yet. `@cell/node` has since shipped.

## Context

The sandbox-v1 draft still leaves decisions that a node service and its clients must make identically. [ADR 0004](0004-bind-sandbox-credentials.md) sets the credential and lease trust boundaries, and [ADR 0005](0005-fix-v1-framing-and-isolation-baseline.md) sets framing and exit interpretation. This decision closes those items and specifies a planned node layer without changing any implemented package dependencies.

## Decision

The normative details are in [Sandbox contract v1](../contracts/sandbox-v1.md). Each decision below covers one of the resolved groups.

| Decision                                                                                                                                                                                                                                                                                                                                                                         | Rationale                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| §§3.2–3.5, 5.1: Verify asymmetric control signatures and permit issuance skew only for external control claims. The node mints and verifies its own exec tokens with a separate per-node HMAC key, strict claims and a bounded lifetime. Re-mint on every successful renewal and renew against the earlier deadline.                                                             | A node cannot mint control credentials, and renewal cannot extend the life of old token bytes.                             |
| §§3, 3.2–3.3, 4.7: Bound identifiers and display fields, bar CLI prefixes from refusal details and ERR messages, and constrain SSH targets. Use fixed `Unauthorized` and `Invalid lease` messages, opaque event IDs sequenced per client, and opaque workload IDs.                                                                                                               | Bounded display fields protect line framing, and opaque IDs and fixed messages avoid exposing unrelated state.             |
| §§3.3–3.4: Distinguish memory pool reservations, CPU quota, concurrent slot and priority gates, and host memory headroom. Zero CPU quota means no CPU quota offered.                                                                                                                                                                                                             | Each refusal names the specific admission constraint and zero cannot behave like unlimited CPU.                            |
| §§3, 3.3, 4.7: Use tRPC v11 with unbatched plain JSON and a fixed tracked HTTPS SSE frame set. Resume with `lastEventId` and use the same outcome mapping for HTTP and SSE errors.                                                                                                                                                                                               | A single wire encoding, cursor and error mapping are needed for interoperable clients.                                     |
| Keep offer order in the fleet layer and attempt accounting, down marks and retry eligibility in the independently versioned [llamactl placement profile](../embedders/llamactl-placement-v1.md). Keep wire error and terminal CLI mappings in §4.7.                                                                                                                              | Clients can change placement without versioning the node contract or changing what a CLI outcome means.                    |
| §§3.3, 4.4: Define `expire` for the active-to-expired transition, `reap` for successful workspace reclamation, and `oom` for a confirmed OOM kill. Keep preempted records through their recorded expiry.                                                                                                                                                                         | Lifecycle events describe distinct outcomes and a valid credential can still distinguish preemption from an unknown lease. |
| §§3.3, 4.1, 4.4: Set `createdAt` at grant, forbid NUL in environment values, and advertise both names of each hello and execution alias pair or neither.                                                                                                                                                                                                                         | Renewals cannot reset absolute lifetime, child environments must be representable, and advertised aliases cannot disagree. |
| §§5–5.1: Fix the CLI source enumeration, Bun version precedence, allowlisted environment, full acquire-to-release sequence, output cap, null input, invocation ID and usage exits. Preserve child exit 64 or 75 and the interpreter's local fallback for those codes.                                                                                                            | Independent clients can send the same requests without changing the frozen exit interpretation.                            |
| §§4.2–4.5, 6: Extend credential scanning to the listed command and acquire fields and credential families. Apply filename patterns to resolved regular-file basenames, including through links. Remove stale denied files during sync before workspace readiness. Refuse tracked nested protected paths, while managing dependency views only at the root and workspace members. | Credentials must stay out of the sandbox without banning unrelated directory names or waiting for workspace GC.            |

## Consequences

The planned `@cell/node` provides transport-agnostic node-service handlers as public entry points. It imports `@cell/contract`, `@cell/executor` and `@cell/backends`. The handlers enforce procedure and verb policy, verify control credentials and exec tokens, mint exec tokens with the provisioned per-node key, and enforce lease ownership and live grants on lease-bound requests. The node owns eligibility and the pure admission function, which applies §3.4's ordering to lease and host inputs. It also owns the acquire queue, priority-pending state and re-evaluation loop through the `waitMs` deadline and sets the thresholds, including the configured host memory reserve. It owns replay protection, including execution ID reuse and per-client event cursors, workspace/FS policy, and the lease state machine with its lifecycle events. It uses the public entry points of `@cell/executor` for local lifecycle, execution and workspace operations, and `@cell/backends` for host isolation. The executor remains responsible for the lifecycle of local lease resources and processes.

The embedder owns the tRPC and SSH transports, including HTTPS/SSE and the authenticated SSH forced command. Its adapters enforce transport authentication, pinning where applicable, wire framing and the binding of the SSH identity and command to the handler request. The forced command runs as the dedicated data-plane account and uses a local channel to the node-service process restricted to that account. The node service takes the client ID from the trusted forced-command configuration, never the caller. The adapters delegate credential and grant verification, error precedence, and verb enforcement to `@cell/node`.

The embedder provisions the node's verification configuration and exec key. It supplies a gate-input provider that `@cell/node` queries on every admission evaluation for measurements (load1, host memory available, swap percentage and guard band), not a grant or refusal. In a fleet, llamactl also owns inventory and placement. A future `@cell/standalone` composes the same handlers with static configuration and a local measurement provider. No package is added in this slice and client dependencies do not change.

The control-credential issuing authority is separate from the node-local embedder role. Control-credential signing private keys are never readable by the node service identity or the embedder's node-local transport identities. A standalone single-host deployment cannot provide this separation and is a known custody exception. It must still keep those keys outside sandbox access.

The client owns credential scheduling, source enumeration and CLI mapping, and the llamactl client owns its placement profile. `@cell/contract` stays runtime-neutral. The draft, version and frozen exit fixture remain pre-publication. The unresolved §8 items are outside this decision.

### Schema follow-ups

The follow-up implementation must make these changes in `@cell/contract`. They are not part of this docs-only slice.

- **Claims and grants (§3.5).** Make `SandboxExecClaimsV1Schema` strict, add required `iat: EpochS` and refine the signed lifetime. Replace the token-expiry equality refinements in `AcquireResponseSchema` and `RenewResponseSchema` with the new cap.
- **Identifiers, display and SSH (§§3, 3.3, 4.7).** Apply the new grammars to `Identifier` (including `LeaseIdSchema`), `execId`, request and lease `tag`, refusal `detail`, ERR `message`, and acquire success `ssh.host` and `ssh.user`. Split the literal `lease_invalid` case out in `DataPlaneErrorSchema`.
- **Events (§3.3).** Rename `EventsRequestSchema.sinceId` to optional `lastEventId` and share its cursor grammar with `SandboxEventSchema.id`.
- **Refusal enums (§3.4).** Replace the three dimension names in `NodeSandboxRefusalSchema` and `SandboxRefusalSchema` with `PoolMemoryExhausted`, `CpuQuotaExhausted` and `HostMemoryHeadroomLow`.
- **Handshake and inline content (§§4.1, 4.4, 6).** Refine alias pairing in `HelloResponseSchema.verbs` and NUL validation in `ExecArgsSchema.env`. Apply the updated content predicate to the listed request fields in `AcquireRequestSchema`, `ExecArgsSchema` and `ExecRequestSchema`, and to existing inline file-content validation.
- **Filename validation (§§4.2, 4.5, 6).** Update the shared basename predicate. Refine `ManifestEntrySchema` and `SyncPlanRequestSchema` by regular-file type and manifest link resolution, and remove basename denial from `SyncPlanResponseSchema` path lists. Limit filename checks in `FsRequestSchema` and `FsResponseSchema` to known regular-file types instead of generic paths and patterns.

### Fixture follow-up

In the implementation slice, update `packages/contract/fixtures/sandbox-v1/exit-table.json` row `v1-defer-pool` from `PoolExhausted` to `PoolMemoryExhausted` in the emitted text, the marker line and the expected verdict reason. Leave `v1-defer-line-wrong-rc` unchanged because its marker-looking text is child output, not a DEFER at rc 1.

This fixture update is done; penumbra's vendored copy must be re-synced in plan slice D40.

### Adjacent follow-ups

For the next contract revision, credential-content coverage is limited to the §6 enumerated set; id_xmss, PuTTY key bodies, and xoxb-, glpat-, hf_ and npm_ tokens are not detected.

Update duplicate-member checking in `decodeExecToken` (§3.5), the ERR decoder (§4.7), and the sync removal conformance assertions (§4.2).

## Alternatives considered

- **One MAC key per node for control credentials.** Better than a fleet-wide MAC key, but still lets a verifier mint control credentials for its own node. Public verification keys avoid giving nodes that authority.
- **Treat an expiring token as valid while its lease remains active.** That would make the signed token expiry advisory, including after renewal.
- **Batch requests or support both event cursor names.** That creates multiple wire paths to validate and makes reconnect precedence ambiguous.
- **Put node contract enforcement in each embedder.** This would duplicate admission, authentication and lifecycle rules across deployments. The node layer shares those rules without owning deployment policy or transport.
- **Put placement policy in the sandbox contract.** That couples client-only changes to node compatibility and conformance.
- **Keep matching credential filenames against every path component.** That excludes directory names and symlinks without identifying a regular file containing credentials.
