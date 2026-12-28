# cell: product rules

## What cell is

cell is a runtime that executes work inside isolated sandboxes on one host, behind a small versioned contract. A client asks for a sandbox of a given kind and flavour, syncs a workspace in, runs commands with streamed output, optionally syncs results out, and releases it.

It ships as:

1. a **versioned contract** (types, schemas, data-plane verbs, exit codes);
2. a **client SDK** and a **conformance suite** that any implementation must pass;
3. a **node executor** that owns the local lifecycle of lease resources, processes, workspaces, caches and garbage collection;
4. **isolation backends**, one per host flavour.

The **node service** (`@cell/node`) provides transport-agnostic sandbox contract handlers. A **standalone mode** (`@cell/standalone`) that embeds it on one host with static configuration and local host measurements is planned.

## Users

cell has two kinds of user, with different dependency rules.

- **Clients** ask a node for sandboxes over the contract. A client depends only on `@cell/contract` and `@cell/sdk`, plus `@cell/conformance` as a test dependency to run the conformance fixtures. **penumbra** is a client: it decides what runs remotely, owns the worktree of record, Git, push and land, and applies write-back itself.
- **Embedders** run a node. **llamactl** is the fleet embedder. It composes `@cell/node` and owns the tRPC and SSH forced-command transports, fleet inventory and placement, and the gate-input provider. The fleet's control-credential issuing authority holds the signing keys separately from the node-local embedder role. `@cell/node` owns the contract's credential verification, pure admission decision, replay protection, workspace and filesystem policy, and lease state machine. It mints exec tokens using its provisioned per-node key and drives the executor and isolation backends through their public APIs.
- Anyone else can run cell standalone on a single host.

## Product rules

1. **The contract is the only coupling between a client and a node.** Clients depend on `@cell/contract` and `@cell/sdk` only, plus `@cell/conformance` as a test dependency. Embedders use `@cell/contract` and the public entry points of the node-side packages, never their internals. The service surface is `@cell/node`, layered above `@cell/executor` and `@cell/backends`. Every published contract change is versioned (see [contracts/README.md](contracts/README.md)).
2. **Fail closed.** A missing backend, an unknown kind, a contract mismatch or an invalid credential refuses the work. It never falls back to running with weaker isolation.
3. **Did not run is distinct from ran and failed.** The contract reports "refused or could not start" separately from the command's own exit code, so a client can fall back without misreading a real failure.
4. **No credential enters a sandbox.** The environment is an allowlist, re-checked on the node. Workspace sync refuses credential files and scans content for token shapes.
5. **Network is per kind, deny by default.** Kinds that need network get it explicitly and narrowly; none get the host network.
6. **Every lease is bounded.** A lease has a TTL, resource limits and an output cap. Expiry kills its processes, at the next sweep the embedder schedules or the next lease-store call that expires the lease (see [When expiry takes effect](embedding.md#when-expiry-takes-effect)); garbage collection never deletes a workspace held by a live lease.
7. **Isolation is honest.** Each flavour documents exactly what it isolates and what it does not, with links to the source and tests (see [SECURITY.md](../SECURITY.md)).
8. **Observable by default.** Every lease and every refusal produces a structured event with its reason.

## Non-goals

- **Fleet admission or placement.** Choosing a node, maintaining fleet inventory and supplying inference-aware measurements belong to llamactl. Standalone supplies local measurements on one host. In either deployment, the node queries the embedder's gate-input provider on every admission evaluation for measurements (load1, host memory available, swap percentage and guard band). The node owns the acquire queue, priority-pending state and re-evaluation loop through the `waitMs` deadline, and applies its own thresholds, including the configured host memory reserve, in contract order.
- **Model inference.** cell runs no models and makes no inference calls of its own.
- **Credential brokerage beyond the contract.** cell does not issue control credentials or mint, store or forward user credentials. The node mints only its own lease-bound exec tokens under the contract. Brokered access (for example a model or tool socket for an agent kind) exists only as the contract defines it, scoped to one lease.
- **Source control.** No worktree of record, no Git push, no pull requests, no land. Write-back is returned to the client, which applies it.
- **A central broker.** There is no control-plane service in the critical path; each node serves its own leases.
- **Multi-tenant hosting for strangers.** cell isolates untrusted code for its operator; it is not a public compute service.
