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

**Versioning route.** The v2 text is a draft section of the v1 contract, labelled `v1.x` (agent kind), and is published only after §2 is amended to allow minor levels, so the draft section carries the same "not in force" label as 0008's draft section (§10). Until that amendment lands, the `kinds-and-classes.ts` row stays exactly as it is in v1. The agent row keeps `runtime: "brokered"` and its current verbs, and admission keeps refusing it with `KindNotOffered`.

**Decision needed:** whether the `v1.x` route is kept, or whether the agent kind moves to a standalone v2 contract document. A standalone document is cleaner for a kind that changes the data plane, but it forks the verb table and the error grammar, and it duplicates the §6 invariants that every kind must keep.

### v2 gating of fs and attach

`fs` and `attach` are declared in the agent row today, but neither has a node implementation, and both are marked `exclusive` in `workspacePolicy`. This ADR marks both verbs as **v2-gated for the agent kind**. In the contract, the §4 verb table entry for `agent` moves `fs` and `attach` out of the "offered" column and into a "v2-gated" column. The §4.4 and §4.5 prose says that these verbs are reserved for the agent kind and that they are not available in v1 or in the v1.x draft until the agent-kind security addendum is recorded.

**Decision needed:** how the gate is expressed in code. Option A removes `fs` and `attach` from the agent row of `workspaceVerbs` now. Option B keeps them in the row and gates them in documentation and in a docs test. Option A changes the shape of `KindPolicy` and needs its own test. Option B leaves the declared surface wider than what can be used. This ADR prefers Option A for `fs` and Option B for `attach`, because `attach` is the verb that depends most on the v2 mux (#128), but the choice is open until review.

The docs test asserts the gate. It reads this ADR and the contract draft and checks that the phrases "v2-gated" and "agent" appear next to `fs` and `attach` in the §4 table and in the §4.4 and §4.5 prose. Under Option A it also asserts that `workspaceVerbs` for `agent` no longer lists those verbs.

### Brokered egress

The lease keeps `--network=none`. No IP route, no DNS and no bridge network are added to the lease. Any outbound request from the agent goes to a node-side proxy listening on a Unix socket that is bind-mounted into the lease. The proxy is the only egress path, and it is the enforcement point. It is not a convention that the agent respects.

**Brokered means lease-scoped.** The proxy accepts only the aliases and capabilities granted to that lease. An alias names a model or tool endpoint, not a host. The proxy resolves the alias to an upstream origin from node configuration, and the lease cannot choose the origin. `brokered` never means arbitrary IP egress. `open` stays reserved and is not offered by any node.

**Byte caps and the runtime.** Per-lease byte caps must be enforced on native sockets. The proxy is built on `Bun.listen`, not `node:net`, for the reason given in ADR 0007's registry proxy notes. The byte cap is checked on both directions, and a cap breach closes the connection and records a denial.

**Relation to ADR 0007.** The registry proxy from ADR 0007 serves a separate unit that runs only during prepare, with the workspace unmounted and lease processes killed. The agent's inference proxy runs during the whole session. The two must not share a socket or a configuration. **Decision needed:** whether the agent broker extends the registry proxy code path with a separate policy object, or runs as a separate proxy. Tracking issue #170 (WP-081) asks the same question for general egress. This ADR recommends a separate proxy object that reuses the CONNECT parser and the origin check, and keeps the registry unit's policy unchanged.

**Decision needed:** the shape of the alias grant. Options are a field on the acquire request, a class-level list, or embedder configuration. The grant must not be settable by the client, so the acquire field is only acceptable if the embedder can narrow it. This ADR prefers embedder configuration, with the class naming only the broker kind.

### Credential broker

Provider keys, gh and git tokens and orchestrator tokens never enter the sandbox. Not the environment, not argv, not stdin, not the workspace and not logs. The §6 content scan still applies to every byte that crosses the data plane. The broker holds the credentials and attaches them to upstream requests. The lease sees only an alias or a capability.

**Decision needed:** where the broker runs. Options are the node service identity, a separate broker process under its own UID, or the embedder (llamactl), with the inference-accounting gateway as the upstream. The broker must never be readable by the sandbox UID, and the sandbox must not be able to reach the broker's control socket except through the lease's granted alias path. This ADR's preferred shape is a separate broker process owned by a distinct UID, with the inference-accounting gateway as its only upstream for model calls. That keeps provider custody out of Cell, which stays fleet-agnostic.

**Per-lease caps.** Spend and rate caps are enforced by the broker, not by the lease. A lease that exhausts its cap receives a refusal from the broker and no new credential material. The cap value is recorded in the lease record so that operators can see why a request was refused.

**Lease authentication to the broker.** **Decision needed:** whether the broker identifies a lease by a capability derived from the exec token, or by a socket that exists only for that lease. A socket per lease is simpler to revoke when the lease ends. A derived capability does not require a new socket per lease. The choice must not give the lease a token that outlives the lease.

### Lease lifetime and renewal

The renewal semantics are normative. The expiry formula is `max(existing, now + min(ttlS, cap - now))`, with `cap = createdAt + maxTtlS`. The exec token stays at most 900 s and never outlives the lease. The SDK renewal loop (`startRenewing`) stays as it is in v1, with its deadline-minus-third schedule, its eight-attempt limit and its requirement that the renewed claims match the original grant.

The hard ceiling for agent is 3600 s from grant. A coding session can be longer than an hour, so a change is needed. Any change to the ceiling for leases longer than 3600 s is a contract change and needs this ADR's acceptance. The options are:

- Raise `maxTtlS` for the agent row, as terminal does with `timeoutS + 60` and no fixed bound.
- Add an idle TTL, as scratch does (`idleTtlS` at most 1800 s).
- Use renewal with an attestation, where the node checks a heartbeat from the broker and the lease's processes before extending.

**Decision needed:** which of these to use, and what the SDK does when the eight-attempt limit is reached during a long session. A bounded retry that ends the session is safer than an unbounded loop, but it can interrupt work in progress. Preemptibility is also open. The agent row has `preemptible?: never` today. The interaction with node drain and with lease survival across a node restart (WP-076, `suspended` state) is open too.

### Session attach

`attach` in v1 is defined as stdio mode only, for ACP. Stdout is raw protocol bytes and stderr is separate. There is no resize or detach in v1, and there is no PTY mode for agents. SSH stdin EOF closes the child's stdin without killing its process group. An SSH disconnect kills the invocation's process group. That last rule conflicts with a long agent session, because a network blip between the orchestrator host and the node would end the agent's work.

**Decision needed:** whether agent attach uses the v1 stdio semantics or waits for the v2 framed mux (#128). If it waits, the agent kind is not offered until #128 lands. If it does not wait, a disconnect must leave the process group running for a bounded grace period, and the client must be able to reattach. This ADR does not decide the grace period. It does require that a disconnect never leaves a process group running without a lease, and that the lease's expiry still kills everything.

**Exclusivity.** While an agent session is attached, `git-in`, `sync-out` and `fs` may not run concurrently under the current `exclusive` marks. The agent's own workspace would then be frozen during a turn. **Decision needed:** whether attach is exclusive, or whether `git-in` and `sync-out` are allowed while attached and serialised with the agent's writes by a per-lease lock.

### Git-in and write-back

`git-in` brings a single-tip bundle into the lease, and the import uses the hardened path from #122: hooks and config disabled, strict `fsck`, and the malicious-bundle corpus (CVE-2024-32002, CVE-2024-32465) refused in full. `sync-out` produces a single-tip bundle of committed changes relative to `base`, inside lease isolation, with git config ignored, hooks and fsmonitor disabled, and no filters. The client rechecks paths and content, and `applyWriteBack` writes only to `refs/cell/out/<lease>`, never to the client's working refs (#123, CVE-2023-23946).

The lease never pushes to a remote. The node never runs git on the host against lease metadata. Write-back happens only through the client.

**Decision needed:** the cadence of `sync-out`. Per turn gives the orchestrator reviewable steps. On release gives fewer exports but leaves work at risk on expiry. The base-commit chain across multiple exports, the mapping of `refs/cell/out/<lease>` to the orchestrator's agent branch and `dispatchBaseline.baseSha`, and the handling of uncommitted work at expiry are also open. This ADR recommends per-turn export with a commit made by the agent, and an explicit refusal to export dirty trees. Uncommitted work at expiry is discarded, and the client is told so in the `expire` event.

### Error and event mapping

The agent kind reuses the existing error surfaces. It adds no new codes in v2 without a contract change.

**Control-plane refusals.** A lease request for the agent kind is refused with `KindNotOffered` while `isOfferedKind` returns false for `brokered`. That is the state until the security addendum gate below is closed. Other refusals use the closed enum in [Sandbox contract v1 §3.4](../contracts/sandbox-v1.md#34-refusal-reasons). `ToolchainMissing` applies when the agent's runtime image lacks the required binary. `InferenceGuardClosed` applies when the brokered inference endpoint is unavailable. `Draining` applies during node drain. No refusal is added for the broker's cap. The broker returns its own refusal to the agent, and the lease record shows the cap that caused it.

**Data-plane errors.** The agent's stdio bridge uses the `@@SANDBOX-ERR <code> <msg>@@` trailer with the existing codes: `reject`, `lease_invalid`, `quota`, `unavailable`, `tool_missing` and `preempted`. The stage order is unchanged: header, token, lease state, grant, implemented-for-node and class (`unavailable`), args and limits, readiness and conflict, then verb policy. A `preempted` trailer is valid only if the `preemptible` decision above allows preemption.

**Events.** Lease events use the `SandboxEvent` shape. Agent sessions emit `acquire`, `renew`, `release`, `expire`, `reap`, `preempt`, `oom` and `refuse` without change. `expire` carries the rule that uncommitted work is discarded.

**Decision needed:** whether to add `egress_denied` to `SandboxEvent` now, as #170 requires, or to defer it until the egress proxy lands. If it is added, its payload should carry the lease id, destination class and rule id, and must not carry the destination's full URL, because the URL can contain tokens.

**Write-back refusals.** `WriteBackRefusal.reason` keeps its three values: `denied-path`, `unsafe-entry` and `secret-content`. The agent kind does not add a fourth value. A refused export leaves `refs/cell/out/<lease>` unchanged and returns the refusal to the client.

### Security addendum gate

The agent kind is a new interactive kind, so #169 (stage C3, WP-077) requires a security review addendum before any node offers it. This ADR makes that a hard gate.

**Gate.** `isOfferedKind` returns true for `brokered` only when all of the following hold:

1. The addendum is merged and signed off as part of the pre-production review in #62 (C67). That review has no open HIGH finding and a clean mutation pass.
2. #170 (stage C4, WP-081) is implemented, so the network mode is `none` or `allowlist` and is published in the lease record. Its addendum cannot be waived.
3. The hardened git-in path from #122 and the write-back path from #123 pass their corpus and conformance checks.
4. The §6 invariants hold for the agent's sandbox: no credentials in workspace, argv, env, stdin or logs; the sandbox never sees operator or node credentials; write-back goes only through the client; no runtime network for the offered kind (`--network=none` unless #170 allowlists a destination); cross-lease reset; distinct sandbox UID, rootless, no-new-privileges, all capabilities dropped, no runtime socket and no `/dev/kvm`.

**Threat model.** The addendum must cover at least these threats:

- Prompt-injected exfiltration through the brokered inference endpoint. The broker's response and request content must pass the §6 content scan, and the model's output must not be able to name arbitrary upstream hosts.
- Credential leakage through logs, the terminal or a tool's error output.
- Write-back escape: symlinks, hard links, submodules or bundle entries that reach outside the workspace or into `.git` config.
- Resource abuse: disk and inode exhaustion (#76), CPU and memory limits, and process fan-out.
- Terminal escape sequences in agent output. The client must always drop OSC 52 and OSC 8 (#93).

**Decision needed:** who signs the addendum for the agent kind, and whether a separate reviewer is required from the orchestrator side. The #62 review is shared with the embedder, so the sign-off owner must be named before the addendum is written.

### Conformance

Conformance has two layers. Both run before the gate opens.

**Behavioural node suite.** `runNodeConformance(factory)`, built on `test/e2e/harness.ts`, covers precedence, caps, SSE and the RC grammar. It depends on #121 (C34) and on #98, the single SANDBOX-RC trailer codec. The agent kind adds cases for the stdio bridge, the error trailer and the `KindNotOffered` refusal while the gate is closed. Those cases must pass on the test host and on the Linux node, because the runtime differs between them.

**Hostile input corpus.** The malicious-bundle corpus from #122 must refuse 100% of cases before `git-in` is offered to an agent lease. #123 covers `sync-out` and `applyWriteBack`, and must show that the only ref written is `refs/cell/out/<lease>`.

**Docs test.** `test/sandbox-v1-docs.test.ts` reads the ADR files and asserts the phrases that mark `fs` and `attach` as v2-gated for the agent kind. This is acceptance criterion 2 of #129 (C43). The test checks phrases, not behaviour, so it does not replace the suites above.

**Linux-host gate.** Deployment of the agent kind on a Linux node depends on #166. Until that gate is closed, conformance runs on the test host only, and the result is not evidence for production.

**Decision needed:** whether the conformance suite for the agent kind is a separate file or extends `runNodeConformance`. A separate file keeps the v1 suite stable. An extension tests the kind through the same factory that every node uses.

## Consequences

- The agent kind is documented but not offered. Admission keeps refusing `brokered` with `KindNotOffered` until the gate above closes. This leaves the v1 contract stable for clients.
- `fs` and `attach` are v2-gated for the agent kind. #126 (fs read-only for terminal and scratch) and #127 (attach v1 for terminal) are independent of this ADR and proceed on their own schedule.
- Interactive sessions depend on #128 (v2 framed mux, resize, reattach, bounded replay) unless the attach decision above chooses v1 semantics with a grace period.
- The brokered inference path depends on #169 (C3, WP-077) for the kind itself and on the broker placement decision above. Provider custody stays outside Cell.
- Egress control depends on #170 (C4, WP-081). Until it lands, the offered kind has no external runtime network.
- Per-lease disk and inode quotas for long agent sessions depend on #76.
- Write-back cadence and the base-commit chain depend on #123. ADR 0008 (result export) is a separate mechanism: `sync-out` moves workspace commits to the client, and result export is a different path.
- The embedder needs work before the agent kind is usable from orchestration. llamactl #1672 (WP-078) exposes attach, fs, signal and an agent endpoint through `sandbox.*`. llamactl #1673 (WP-083) provides lease network policy.
- The orchestrator side depends on Penumbra #725 (WP-079), where the worker becomes the client of a sandbox-hosted agent. That work depends on WP-016 (ACP session continue).
- Signal handling for agent processes depends on #124.
- Cell stays fleet-agnostic. The broker, the orchestrator tokens and the deployment topology belong to the embedder and the orchestrator, not to Cell.

**Decision needed (open decision 7):** whether tool commands inside an agent lease, such as tests and builds, run in the same lease or in nested check leases. `prepare` with the registry stays check and build only today.

**Decision needed (open decision 8):** whether the agent kind ships first for `linux-container` only, or also for `linux-guest`.

## Alternatives considered

- **Agent on the host with check leases only (today).** Rejected because the agent would run outside lease isolation, so the §6 invariants could not be enforced on its process, its environment or its writes. Check leases remain the path for tests and builds.
- **Open network for the agent.** Rejected because prompt-injected content could exfiltrate workspace data or credentials to arbitrary hosts. Offered kinds have no external runtime network, and #170 is the only route to an allowlist.
- **Credentials injected via environment variables.** Rejected because environment variables are visible to the sandbox process, to its children, to crash dumps and to tool output. The broker design keeps the lease to an alias or a capability.
- **Host-side git export instead of `sync-out`.** Rejected because running git on the host against lease metadata gives the lease's workspace a path into host git state. Export happens inside lease isolation, and only the client writes to `refs/cell/out/<lease>`.
- **Nested leases for every tool command, decided now.** Rejected as the default because each nested lease adds admission, quota and cleanup cost, and the decision belongs to open decision 7. The choice is not closed here.
