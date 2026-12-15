# 0009. Run a coding agent process inside a Cell lease

- Status: proposed
- Date: 2026-12-16
- Note: takes the next free number at merge; if another ADR merges first (for example the planned macOS realization ADR from #111), renumber this file and its references.
- Note: acceptance requires the independent review, the pre-production security review (#62), and the agent-kind security addendum defined in this ADR. Until those are recorded, this decision stays proposed.

## Context

Today the agent's interactive process runs on the orchestrator host, in the host worktree of record, as an ACP stdio seat. It is labelled "not isolated" (tier T0). Only its test, lint and typecheck commands reach T1 check leases, and only through the Penumbra client's routing rules. The agent process itself has access to the host filesystem and the operator's credentials. R21 ("Cell is the isolation target, not a caveat") makes host worktrees a transitional state. Stage C3 of the Cell track (interactive workspace, T2) is the gate for moving engineering sessions off T0. Its work item WP-077 (tracking #169) says the agent kind should run one brokered inference endpoint with ACP stdio bridged over the data plane, and that "the ADR in #129 must land first."

The contract already names the agent kind. In `packages/contract/src/schemas/kinds-and-classes.ts` the agent row is `flavours: ["linux-container", "linux-guest"]`, `runtime: "brokered"`, `maxTtlS: 3600`, and `workspaceVerbs: [...gitVerbs, "fs", "attach"]`. None of this is offered. `isOfferedKind` returns true only for runtime `none`, and admission in `packages/node` returns `KindNotOffered` for every `brokered` class. The control plane skips such classes and cites §3.1, which says brokered rows "must not be offered in v1." The agent kind therefore cannot be acquired.

Several verbs the agent row advertises are not implemented. On the node, `git-in`, `sync-out`, `fs`, `attach` and `signal` are absent from the `implemented` set in `packages/node/src/data-plane/policy.ts`. The `DataPlaneVerbHandlers` type has no streaming bidirectional handler. `attach` and `fs` are marked `exclusive`, which would block every other workspace verb while an agent session is attached. The contract text for §4.4 and §4.5 already reserves both verbs "for the agent kind, which is not offered in v1."

Lease lifetime is capped. Renewal sets expiry to `max(existing, now + min(ttlS, cap - now))` with `cap = createdAt + maxTtlS`. The exec token is at most 900 s and never outlives the lease. The SDK renews at `deadline - ttlS/3` with at most 8 attempts and stops when the deadline no longer advances. For agent, the hard ceiling is 3600 s from grant. An agent session is expected to run longer than that.

Network egress has one precedent. ADR 0007's registry fetch runs in a separate rootless unit with `--network=none`. It reaches only node-configured origins through a node-side CONNECT proxy on a bind-mounted Unix socket, and lease processes are killed first. Under Bun on Linux, `node:net` writes do not apply backpressure, so any proxy that enforces byte caps must use `Bun.listen`. The llamactl relay already made this switch.

The contract is pre-publication. §2 says v1 has no minor level, so even additive changes are a version bump once the contract is published. ADR 0008 handled this by adding a draft section marked "not in force" and noting that §2 must be amended before publication. This ADR follows that pattern.

Scope of this ADR: docs and contract only. It defines agent kind v2, marks `fs` and `attach` as v2-gated for the agent kind, and sets the conditions under which the kind may be offered. It does not implement anything. `isOfferedKind` and admission keep refusing `brokered` with `KindNotOffered` until the addendum and implementation land.

## Decision

The agent kind is designed as a v2 kind. It runs an ACP-speaking coding agent process inside a lease on the Linux node (and, later, on the linux-guest flavour). The agent's workspace is a git checkout delivered by git-in. Its changes leave the lease only as committed bundles through sync-out, which the client applies to a quarantine ref. Its network access is limited to brokered inference and tool endpoints, enforced by a node-side proxy outside the lease. Provider credentials stay outside the sandbox.

This ADR does not change the v1 contract in force. Its normative text goes in a new draft section of [Sandbox contract v1](../contracts/sandbox-v1.md), marked as a draft "not in force," and in a corresponding note in `kinds-and-classes.ts`.

### Kind policy and versioning

**Versioning route.** The v2 text is a draft section of the v1 contract, labelled `v1.x` (agent kind), and

## Status

This draft ended early: the text stops partway through the "Kind policy and versioning" subsection. The remaining decision sections, consequences, and alternatives still need to be written before review.
