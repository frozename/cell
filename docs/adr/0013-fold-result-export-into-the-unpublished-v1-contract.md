# 0013. Fold result export into the unpublished v1 contract

- Status: accepted; supersedes 0008 in part
- Date: 2026-12-31
- Accepted: 2027-01-01
- Note: the maintainer accepted the decision to fold result export into the unpublished v1 contract, off by default. The pre-production security review (#62) still gates activation, as ADR 0008 records.

## Context

[ADR 0008](0008-result-export-declared-output-files.md) drafts result export as [section 10 of sandbox contract v1](../contracts/sandbox-v1.md) and labels it `v1.1`. Its versioning section says that publishing the draft requires amending section 2 to admit minor levels, and that exact contract-string comparison makes a `v1.1` node and a `v1` peer refuse to run work together. Issue #168 implements the draft, and it cannot start its schema work until the version question is settled, because every schema, claim and conformance vector it adds depends on the answer.

The forces:

- v1 is not published. The contracts README says so, and `AGENTS.md` and the `@cell/contract` README allow the draft to be revised before publication without a `CONTRACT_VERSION` bump, fixture changes or a conformance run. Section 2 of the contract, though, says that additive changes are still a bump and that v1 has no minor level, with no pre-publication exception, and section 9 still flags the pre-publication allowance for owner sign-off.
- A `v1.1` level has a real cost. Comparison is exact, so a `v1.1` node refuses every `v1` client, penumbra and llamactl included, unless the contract defines negotiation and the conformance suite covers both versions. It would also need parallel schemas (a second verb enum, class, claims, offer, `hello` and request union) and a node switch selecting which surface it serves, all for a version that no published peer speaks.
- [ADR 0009](0009-carry-optional-exec-phase-timings-in-the-rc-trailer.md) already chose the other path for an optional, default-off field: it rejected a `v1.1` label for exactly the exact-comparison reason and used the pre-publication allowance.
- Export produces a PAX tar on the node and the client verifies it. The deterministic PAX writer lives in `@cell/sdk` (`packages/sdk/src/archive-writer.ts`). The executor, which must write the `export-read` body, may depend only on `@cell/contract` (the `LAYERS` table in `eslint.config.mjs`), and the conformance digest vectors must pin the bytes the production writer produces, not a test copy.
- The client reads that tar from the node, which it does not trust. It needs a reader that accepts only the writer's bytes and a member digest it can compute as the bytes stream, because a member can be 512 MiB. The contract is pure, so it has no host hasher, and WebCrypto's digest takes its whole input at once.
- Cell is consumed as a vendored snapshot of an exact commit ([Consuming cell](../embedding.md#consuming-cell)). llamactl vendors one: the snapshot copies `@cell/contract`, `@cell/sdk` and the other runtime packages byte for byte, and the consumer verifies its commit and tree digest in CI.

## Decision

### Versioning: no minor level

Result export folds into the unpublished v1 draft, off by default. There is no `v1.1` and no minor level:

- `CONTRACT_VERSION` stays `v1`, and the version string nodes report in `sandbox.offer` and `hello` is unchanged. No `v1.1` constant, guard or version string is added.
- The export additions are in-place, optional, default-off additions to the v1 schemas, not parallel copies. No `V11` schema exists, the data-plane verb enum is extended in place when #168 adds the verbs, and no node selects between contract surfaces, because there is only one.
- Section 10 stops calling itself `v1.1`. It is the result-export part of the v1 draft and stays off until the grant below is set.

This replaces the versioning section of ADR 0008. The rest of ADR 0008 — the verb pair, the declaration, the two grant gates, the export directory and confinement, the caps, the error mapping, the credential policy and the conformance corpus — stands unchanged.

### Contract change policy

Section 2 and the contracts README state one rule:

- Before publication, the v1 draft may be revised in place without a version bump, fixture changes or a conformance run. This confirms the allowance section 9 flagged for sign-off.
- A pre-publication revision that adds a capability ships off by default: its fields are optional and their absence keeps the prior behaviour, and its grants are set by nothing that ships.
- Publication still requires the schemas and green conformance suites. After publication every change to a verb, field, exit code, refusal reason, marker line or event shape is a new major version (`v2`), additive or not. The contract has no minor level.

A node omits an optional field it leaves at its default, so a peer on the same snapshot sees no difference while export is off. A peer on an older draft snapshot would refuse a class that carries an unknown key; that is acceptable before publication, because consumers pin an exact snapshot and move to a new draft by bumping it.

### Grant

Export is granted only through the per-class flag `SandboxClass.export`, a boolean with default `false`, admitted only for kind `check`. A class that sets it for another kind is invalid. Nothing shipped sets it to `true`: no built-in class, fixture or default configuration. Enabling export is a per-class operator act after the implementation (#168) lands and the pre-production security review (#62) signs off on the class that grants it. This is the second gate ADR 0008 already describes; this decision fixes its type as a plain boolean rather than `false` only, so the enabled conformance and backend tests can exercise a granted class.

### Archive code location

The deterministic PAX writer moves from `@cell/sdk` into `@cell/contract`. The writer imports only `MAX_TRANSFER_BYTES` and no host module, so the contract stays pure: no `node:*` import, no `bun` module, no environment read. `@cell/contract` is the only layer both the SDK and the executor may import, so the node's `export-read` body and the client's verification share one implementation, and the conformance vectors pin its bytes. The SDK re-exports the writer, so its behaviour and export list do not change.

The strict `export-read` reader and a streaming SHA-256 live in `@cell/contract/untrusted`, the entry point for bounded work on untrusted input. The reader, `readExportTar`, accepts only the bytes the writer produces, compares each member's headers with the ones the writer would emit, refuses the whole body on any difference and returns each member's path, size and SHA-256. The SHA-256 is internal to the package: it is pure, hashes a member as it streams, and is pinned against known vectors. The reader checks the path grammar and order the writer enforces, not the export grammar or the selection; the client checks every member's path, size and digest against the plan, as section 10.3 requires.

This widens `@cell/contract` from schemas, constants and pure helpers to also carry a pure byte encoder, a pure byte decoder and a pure hash. The contract entry-export locks record the new exports of both entry points in the same change as each addition. This decision covers the writer, the reader and the hash, and no other archive code.

### Settled details

- The `outputs.maxBytes` and `outputs.maxFiles` defaults stay 536870912 (512 MiB) and 1024, as ADR 0008 set them.
- Section 10.4 may group refusal conditions that share a code, and says that it does.
- No MCP tool exposes export. [ADR 0012](0012-generate-mcp-tool-definitions-from-the-contract-schemas.md) stands; `tools.json` changes only if a schema its generator reads changes, in which case it is regenerated with its pin.

## Consequences

#168 can add the export schemas as default-off fields of the v1 schemas, without copies, without a version constant and without a node switch, and each slice can be reverted on its own because nothing ships enabled. Penumbra and llamactl keep speaking `v1`; a class that never sets `export` and an acquire that never declares `outputs` behave exactly as before.

The cost is that the v1 draft grows before publication, so the publication review must cover section 10 as part of v1. The contract must never gain a minor level, a second version string for export, or an export grant set by default. ADR 0008's status line records that this decision supersedes it in part, as ADR 0001 requires.

Moving the writer and adding the reader change the vendored snapshot: the next llamactl snapshot bump carries new `@cell/contract` modules and new contract exports, so its pinned commit and tree digest move with that bump. The SDK's writer exports are unchanged, so llamactl code that imports them keeps working.

## Alternatives considered

- **A `v1.1` minor level (ADR 0008's label).** Rejected: exact comparison makes `v1.1` refuse every `v1` peer unless the contract defines negotiation and dual-version conformance, and it needs parallel schemas and a node surface switch for a version nobody has published against.
- **A separate `sandbox-v1.1.md` document.** Rejected for the same reason, and because it splits one unpublished draft across two files.
- **`export` as `false` only.** Rejected: it blocks the enabled conformance and real-backend tests unless a test-only override is allowed, and an override is a second, weaker gate.
- **Keep the writer in the SDK and give the executor its own.** Rejected: two writers can drift, and the conformance vectors can pin only one of them.
- **Put the reader in the SDK, or hash with a host module.** Rejected: the reader must compare headers with the writer's own encoder, which lives in the contract, and a host hasher would break the contract's purity. WebCrypto's digest would hold a whole member in memory.
- **Let the executor import the SDK.** Rejected: it reverses a dependency direction in `LAYERS`, which is an architecture change larger than the move.
