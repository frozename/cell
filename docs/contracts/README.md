# Contracts

The contract is the only coupling between cell and its users. It consists of the versioned document in this directory, the types and schemas in `packages/contract`, the fixtures, and the conformance suite in `packages/conformance`.

The current draft is [`sandbox-v1.md`](sandbox-v1.md). It is not published until the schemas and conformance suites land. Its exit and stderr examples are in [`packages/contract/fixtures/sandbox-v1/exit-table.json`](../../packages/contract/fixtures/sandbox-v1/exit-table.json).

Embedder policy is outside the contract. The [llamactl placement profile](../embedders/llamactl-placement-v1.md) is versioned independently and does not change node compatibility or conformance.

## Versioning policy

- The contract has a single version, `CONTRACT_VERSION` in `packages/contract/src/index.ts` (`v1`, `v2`, …). Every node reports it in `hello`; a client that speaks another version refuses the node (`ContractMismatchError`).
- Before publication, the draft is revised in place: no version bump, no fixture change and no conformance run, including for additive fields and verbs. A revision that adds a capability ships off by default, with optional fields and a grant that nothing shipped sets. Result export (section 10 of `sandbox-v1.md`) is part of the v1 draft on those terms. See [ADR 0013](../adr/0013-fold-result-export-into-the-unpublished-v1-contract.md).
- After publication, **any change** to a verb, a field, an exit code, a refusal reason or an event shape is a new version: a new document `sandbox-vN.md`, a bump of `CONTRACT_VERSION`, updated fixtures and a green conformance suite, in the same pull request. There are no unversioned "compatible" edits.
- There is no minor level (`v1.1`): an additive change after publication is a new major version like any other.
- Editorial fixes to a document (wording, typos) that change no behaviour do not bump the version.
- A published version's document is never edited for behaviour. It is superseded by the next version.
- A node may serve more than one version during a migration only if the contract document of the newer version says so explicitly and the conformance suite covers both.

## Consumers

- llamactl and penumbra pin an exact contract version and run the conformance fixtures for it in their own test suites.
- A contract bump in cell is released before either consumer moves to it. Consumers move by bumping their exact pin.
