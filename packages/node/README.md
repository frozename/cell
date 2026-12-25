# @cell/node

## Purpose

The transport-agnostic node service. Its handlers verify control credentials and exec tokens, decide admission, enforce replay protection and workspace and filesystem policy, and own the lease state machine. An embedder supplies the transports (HTTPS, SSE, SSH forced command), the node's verification configuration and the host gate measurements. The package drives `@cell/executor` and `@cell/backends` through their public entry points. It depends on `@cell/contract`, `@cell/executor` and `@cell/backends`.

## Stability

Pre-alpha. The package is private and versioned `0.0.0`. The service layer is defined by ADR 0006 in the repository. Embedders use only the entry point below; everything else under `src/` is internal.

## Entry points

The only entry point is `@cell/node` (`src/index.ts`). It exports these runtime values:

- `createNodeService`, the usual entry. It resolves to a `NodeService` after workspace recovery and owns one lease store, admission queue and runtime registry.
- `createControlPlane`, `createAdmission` and `handleDataPlane`, the parts the service composes. An embedder normally reaches them through the `NodeService` rather than constructing them for the same node.
- `NodeServiceError` and its subclass `LeaseStoreError`, the coded errors for refused configuration and refused lease state. Switch on `code`; `docs/embedding.md` lists the codes.
- `ClientContentStore`, the optional per-client content store an embedder opens and passes as `contentStore`, and `ContentStoreRefusal`, the coded error for its refused operations.
- `createEd25519CredentialVerifier` and `createEd25519CredentialDecoder`, a reference `verifier` and `decodeCredential` for Ed25519 control credentials. The node uses them only when an embedder passes them. Both take the public keys as arguments and throw a `TypeError` for a key that is not an Ed25519 public key, for a small-order key and for two keys with the same issuer and key ID.

Everything else exported is a type (dependencies, requests, results, events, health and snapshots) and is erased at runtime. `docs/embedding.md` describes the wiring.

## Export lock

`test/entry-exports.test.ts` imports the entry point as a namespace and compares its runtime keys with a literal list. Adding, renaming or removing an export fails that test until the list is updated in the same change.
