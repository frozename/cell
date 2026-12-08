# 0002. cell is a separate runtime; llamactl embeds it and penumbra is a client

- Status: accepted
- Date: 2026-12-08

## Context

Remote execution sandboxes were first designed as a feature inside llamactl: llamactl would own inventory, admission next to model inference, leases, the node data plane, the isolation runtimes and the contract, and penumbra would consume it. The sandbox runtime itself (contract, executor, isolation backends) does not depend on anything specific to llamactl, and it is useful on a single host without a fleet manager. Keeping it inside llamactl would couple its release cadence, its threat model and its test matrix to a much larger codebase.

## Decision

The runtime is its own public repository, cell. It contains the versioned contract, the client SDK, the conformance suite, the node executor, the isolation backends and a standalone single-host mode.

- **llamactl is an embedder.** It runs cell as its node runtime through the public entry points of `@cell/executor` and `@cell/backends` only, and keeps the fleet layer: inventory, inference-aware admission, leases and node credentials.
- **penumbra is a client.** It depends only on `@cell/contract` and `@cell/sdk`. It keeps the worktree of record, Git, push, land and write-back.
- **cell is public from the first commit** and adopts the strict tooling and rules of llamactl and penumbra from day one, taking the stricter variant where they differ.

## Consequences

- The contract lives in cell (`packages/contract`, `docs/contracts/`). llamactl and penumbra pin a contract version and run the conformance suite against it.
- The public entry points of `@cell/executor` and `@cell/backends` are an interface too: an embedder breaks when they change, so they change deliberately and are released like the contract.
- cell never imports llamactl or penumbra. Fleet concerns stay out of cell (see `docs/product.md`).
- Releases of cell must precede the llamactl and penumbra changes that depend on them; consumers move by bumping an exact pin.
- Being public from day one rules out committing host names, user names, internal paths, session notes or plans.

## Alternatives considered

- **Sandbox runtime inside llamactl**: simpler for the first slice, but no standalone use, a contract owned by one consumer, and a test matrix tied to llamactl's.
- **Sandbox runtime inside penumbra**: penumbra is the client, not the host; it would invert the trust boundary.
- **Private repository first**: delays the public review the isolation claims need, and invites private details into history that later block publication.
