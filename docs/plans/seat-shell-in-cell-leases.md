# Seat shells in local and remote cell leases

Status: plan, 2026-12-17. Scope: the orchestrator's non-interactive seat shell commands on a local Apple-silicon macOS node, with offload to a second macOS node and a shared Linux GPU host. The local slice deliberately does not require PTY attach, `fs`, `git-in`, `sync-out`, restart survival, or brokered egress. Remote offload adds `git-in` and `sync-out`; PTY attach, `fs`, restart survival, multi-node fleet management beyond the placement profile, and brokered egress remain outside this plan.

## Backend and topology decision

Choose `linux-guest` backed by Apple's `container` CLI, with one lightweight Linux VM per lease, on the orchestrator host and the second macOS node.

Why this remains the shortest safe path on macOS:

- It is the flavour already assigned to `terminal` and `agent` on macOS by ADR 0003 and narrowed by ADR 0004. Using it for seat shells does not require reversing the host-kernel terminal prohibition.
- Apple `container` gives each container its own VM. Read confinement is strong because the guest sees only explicit virtiofs/bind mounts. For a local lease, mount exactly the task worktree at `/workspace`; no `$HOME`, daemon state, credential directories, or unrelated checkout is present to the guest at all.
- Apple `container` 1.8.0 supports independent networks, `container exec` with cwd/user/env/stdin, CPU and memory limits, labels, and forced deletion. Measured on a real Apple-silicon host: `--network none` is not usable (the container never finishes starting and the container service stays wedged until restarted), so a seat class uses a dedicated `--internal` (host-only) network on a fixed IPv4 and IPv6 subnet with DNS disabled. An internal network is not a sealed network: the guest can reach any host service bound to all interfaces through the network's gateway address (verified with a sentinel listener). The host therefore needs a firewall rule that drops all traffic from the seat subnets (a pf anchor on macOS, loaded at boot), and the backend probe must fail closed unless a host-reach sentinel test passes. The only terminal network policy in contract v1 remains no egress.
- It avoids the hardest parts of #138: provisioned `_llsbx` users, sudoers-scoped launchers, per-slot process reset, an RSS watchdog, loopback port partitioning, and a generated host-kernel SBPL boundary. Those are all still needed before `darwin-native` can serve even `check` or `build`, and ADR 0003 forbids terminal-like work there.
- Running the existing Linux Podman backend inside Lima or `podman-machine` reuses code, but adds a second VM lifecycle, a shared guest kernel across leases, another workspace-mounting boundary, and a second transport/inventory problem. It is weaker and not shorter once orchestration is counted.

Risks that must stay explicit:

- Apple `container` is young and must be pinned and probed. It is not present on every macOS host. The probe fails closed; there is no Podman, Lima, or host fallback for seats.
- Linux guests cannot run macOS-only tools. Such commands must fail rather than fall back to the host.
- A read-write host bind makes every working-tree file available to the workload, including credential files left in it. Before mounting, scan the worktree with the existing filename and content rules and refuse on a hit. `.git` is not part of the first local slice's guest view: the backend masks or over-mounts it and fails closed if it cannot prove that protection. Git stays with the orchestrator outside the local lease until hardened `git-in` exists. After the first command, the orchestrator must still treat the worktree as untrusted.
- A host bind has no per-lease disk or inode quota. A disk fill can consume host free space until a copy/volume-backed workspace or an applicable host quota mechanism lands. Memory, CPU, pid, timeout, and output limits are still enforced.
- VM startup adds latency to the first command in a lease. Reuse the lease for the seat's commands in that worktree until expiry or release; do not create one VM per command.
- The sealed seat network blocks package installation and other network-dependent shell commands. Do not weaken it opportunistically; brokered/allowlisted egress is stage C4 (#170), not part of the first seat slice.

The shared Linux GPU host runs Linux (confirmed by the owner) and uses the existing rootless Podman `linux-container` backend. Production admission waits for the #166 gate, which must also cover network policy equivalent to the macOS firewall rule: seat containers get no route to host services or the LAN, proven by the same host-reach sentinel.

This is a narrow first slice of stage C5 (#171), not the whole macOS backend programme. The Linux production gate (#166) is not a code dependency for macOS development, but its evidence bar is: no new flavour, node, or interactive kind is generally offered before real-host adversarial evidence and a security-review addendum pass.

## Topology and transport

The orchestrator host runs a local node. The second macOS node and the shared Linux GPU host each run an independent node with its own lease store, admission queue, backend inventory, credentials, and operator drain state. The orchestrator is the client and owns only candidate ordering/retry; it does not move fleet inventory, node inventory, or placement policy into cell's node contract.

Remote nodes use the pinned contract transport: HTTPS tRPC/SSE for control and authenticated SSH forced commands for the data plane, with TLS SPKI pins and SSH host-key verification provisioned out of band. The local candidate may remain an in-process adapter, but it must present the same lease-session semantics and must not become a host-execution escape hatch.

What exists today: sandbox v1 defines the control and data-plane protocols; `@cell/node` implements the transport-independent control handlers and data-plane service; `@cell/sdk` has pinned HTTPS acquire/renew/release in `client-control.ts` and the pinned SSH data-plane adapter in `client-ssh.ts`; `createClientDependencies` wires those for one selected node; the example demonstrates in-process overrides. What is missing: production HTTPS/SSE and SSH forced-command server wiring, SDK support for the `sandbox.offer` discovery procedure, multi-node client dependencies, the #131 `runWithCandidates` loop, remote lease-session batching, implemented `git-in`/`sync-out` handlers, and deployment/credential provisioning for the two remote nodes.

Placement is pure client policy. `runWithCandidates` implements docs/embedders/llamactl-placement-v1.md without sorting or mutation inside `runClient`: candidates are tried in offer order, down marks last 60 s in memory, pre-exec failures move to the next candidate, and once execution request header bytes have been sent only `transport` or `preempted` may re-place. That post-exec retry happens at most once, on a different node, and only when the placement profile sets `placement.retryAfterExec`. Seat shell batches default it to false because their file writes are not generally idempotent; a seat may opt in only for a batch it knows is safe to repeat.

## Workspace custody

Use two explicit workspace modes:

- **Local bind** is the phase 0-4 model. The orchestrator's enrolled worktree is the lease's only bind at `/workspace`, `.git` is masked, and command writes are immediately visible in that worktree. This mode is valid only on the local node.
- **Imported snapshot** is required for every remote lease. The remote node cannot bind-mount the orchestrator's worktree, so the lease is a run-only mirror refreshed from the orchestrator at each command-batch boundary. The orchestrator-side worktree remains the source of truth.

Choose the run-only mirror, not a remote lease-as-source-of-truth session. A source-of-truth remote lease would require every seat file edit to cross the network or be reconciled later, making edits latency-sensitive and creating a long-lived divergence/write-back window. The mirror model pays import/export latency only at batch boundaries, keeps the seat's existing orchestrator-side file-edit path unchanged, and bounds write-back risk to a validated batch. Its cost is that overlapping edits cannot be casual: the orchestrator holds a per-worktree batch mutex from snapshot capture through write-back validation/apply. Local edits may resume after that; a later batch imports a fresh snapshot.

The remote batch flow is:

1. Under the batch mutex, scan the worktree, construct a WIP commit with a temporary index (including eligible untracked files and excluding protected paths), create exactly one bundle for that head, and import it with hardened `git-in` (#122). Bundle import verifies object integrity with strict fsck, ignores supplied config/hooks/external filters, rejects submodules, special entries, protected paths and unsafe checkouts, has a malicious-bundle corpus that is 100% refused, and passes a linux-real round trip.
2. Run the seat's sequential commands in that batch on the lease. Keep the existing one-live-exec rule. The lease is reused across batches only if a later `git-in` refresh is implemented safely; otherwise release and acquire a fresh remote lease per batch.
3. Export with `sync-out` (#123). Contract v1 carries terminal write-back as commits, but arbitrary shell commands do not commit. The implementation must therefore create a node-controlled, hook-free transfer commit of eligible dirty workspace changes inside lease isolation before bundling, or amend the contract if that behavior does not fit v1. A shell command must never be required to run Git for its writes to return.
4. The SDK's `applyWriteBack` writes a complete, validated export only to the quarantine ref `refs/cell/out/<lease>` in the orchestrator-side repository. It never writes `HEAD`, the index, working refs, hooks, config, or the working tree, and it discards partial payloads.
5. The orchestrator validates the quarantined objects and diff before applying them: strict object integrity, exact expected base, no hooks/config/fsmonitor/external filters, path confinement, protected-path and credential-content policy, expected file types, and no submodule or special entries. Only then does it apply the diff to the worktree with trusted local machinery. Base mismatch, refusal, truncation, or validation failure means no working-tree mutation; the quarantine ref is evidence, not truth.
6. After validation/apply or refusal, release the batch mutex. The next batch captures the now-current orchestrator-side state, so seat file edits made outside the lease are naturally included in the next mirror.

The remote mirror is disposable. If transport is lost, the orchestrator does not infer whether writes happened, does not apply partial write-back, and does not reuse the uncertain mirror. A validated command result can still be returned when it was authoritatively received, but its write-back is applied only through the quarantine path above.

## Shared-host admission policy

Both remote hosts also serve interactive and inference work. Leases stay subordinate by configuration, not by best effort:

- Measure host load1, available memory, and swap through the node host-gate inputs on every admission evaluation; set conservative thresholds so `LoadHigh`, `HostMemoryHeadroomLow`, and `SwapHigh` refuse new leases when the host is busy. Preserve `InferenceGuardClosed` where the host reports a guard band.
- Start with one active seat slot per remote node and at most two on the local node. Every `term-seat` class has explicit positive CPU and memory caps; increase either only after soak evidence. Disk/inode budgets are required where the backend can enforce them and remain a documented gap for local binds.
- The shared Linux GPU host receives no GPU access by default: no GPU device nodes, runtime hooks, driver libraries, device cgroup rules, or GPU-specific environment are added to the lease. The real-host gate must prove their absence from inside the lease.
- Each node has an operator drain/disable switch. Drain refuses new acquires while existing leases finish or expire; disable refuses all new acquires immediately. The switch is per node and independent of the orchestrator's candidate ordering.
- Candidate order is local first. Offload only when the local node is saturated or refuses admission, or when the seat's placement profile deliberately requires a remote node for the task. No GPU task is a reason to offload while GPU access is denied.

## Dependency-ordered phases

Local-first implementation remains phases 0-4; each heading marks whether that phase is a prerequisite for remote offload.

### 0. Decision record, runtime pin, and failing real-host spike — S — remote prerequisite

Scope: write the next ADR (issue #111's number is stale because ADR 0008 is already used) selecting Apple `container` for `linux-guest` seat shells and recording the direct-worktree custody, `.git` masking, credential-scan, disk-quota, remote imported-snapshot custody, transport, and shared-host decisions. Pin a minimum CLI version and the Linux image digest procedure. Add the opt-in real-macOS test lane skeleton proposed by #115 and the host-reach sentinel case proposed by #113. The spike must also record, on the pinned CLI version, that a container on the sealed `--internal` network can mount the worktree, cannot reach a listener bound to all host interfaces once the host firewall rule is loaded, and that the container service starts cleanly after a restart (1.8.0 wedges after a failed start, so the backend needs a startup health check and a restart path). The firewall rule and its boot loader are host prerequisites owned by the operator, not by cell.

Touches: `docs/adr/`, `docs/contracts/sandbox-v1.md` section 8 links if the ADR closes any, `packages/backends/test/darwin-real/`.

Test-first acceptance: the real-macOS probe test asserts that a `linux-guest` backend is available and fails by assertion against today's `pendingBackend`; the spike records whether `create`, `start`, `exec`, `stop`, `delete`, `--network none`, bind mounts, a `.git` mask or over-mount, stdin, and output streaming behave as required. No production implementation in this phase.

### 1. Apple-container `linux-guest` backend core — L — remote prerequisite

Scope: implement `IsolationBackend` for `linux-guest`. Probe the exact CLI and host support; create one labelled VM/container per lease with the pinned image, the dedicated sealed `--internal` network (never `--network none`), no published ports or sockets, no SSH-agent forwarding, a read-only root, bounded tmpfs scratch, CPU and memory limits, a proven pid limit or a probe refusal, exactly one workspace bind for local mode, and a proven `.git` mask or over-mount inside the guest. Implement streamed `container exec`, cwd validation, explicit env, stdin EOF, cancellation, unit kill, forced deletion, labels for live inventory, and idempotent cleanup. Do not implement dependency prepare, workspace reuse, or a fallback mechanism.

Touches: new `packages/backends/src/darwin/linux-guest/` modules, `packages/backends/src/darwin/index.ts`, `packages/backends/src/index.ts`, unit tests under `packages/backends/test/darwin/`, real-host tests under `packages/backends/test/darwin-real/`.

Test-first acceptance: fake-`container` tests fail on missing/incorrect argv and cleanup before implementation; the real-host lane then proves that a file outside the single bind cannot be read, `.git` is absent inside the guest while remaining intact on the host, a write appears only in the mounted fixture worktree, a network sentinel cannot be reached, timeout/cancellation leaves no lease process, and release deletes the VM.

### 2. Terminal-kind external-workspace vertical slice — M — prerequisite for local-bind mode only

Scope: add an explicitly embedder-opt-in `external` workspace mode for `terminal` leases. The embedder maps an authenticated `(client, workspaceKey)` to a canonical enrolled worktree path out of band; no host path enters the wire contract. The workspace is ready at grant after the embedder's pre-mount scan; sync/GC never re-scans, mutates, adopts, quarantines, or deletes it, and the backend receives it as its only bind. Permit `terminal` provisioning in this mode only when `linux-guest` is available. Grant only `hello`, `version`, `probe`, `exec`, and `run`; omit `prepare`, `git-in`, `sync-out`, `fs`, `attach`, and initially `signal`. Keep the existing one-live-exec rule.

Touches: `packages/executor/src/exec/types.ts`, `packages/executor/src/lease/runtime.ts`, `packages/node/src/node-service/types.ts`, `workspace-provision.ts`, `runtime-registry.ts`, `handlers.ts`, and their tests. No contract schema change is expected because the contract already permits a node-provisioned ready workspace, but the ADR must say so explicitly.

Test-first acceptance: with the flag off, `terminal` acquire fails by assertion with `KindNotOffered`; with it on, a fake backend receives the exact enrolled path and exec starts without any sync/import verb; GC does not remove the external tree; unimplemented verbs are refused; release/expiry terminates the unit.

### 3. SDK lease-session surface — M — remote prerequisite

Scope: export a small lease-session API separate from one-shot `runClient`: acquire a named class/kind, connect, discover, renew, execute sequential commands on one lease, and release. It validates contract versions and trailers, generates fresh exec IDs, enforces per-call timeout and output cap, keeps at most one exec in flight, returns structured refusal/transport errors, and either streams through callbacks or collects bounded output. It does not sync, import, export, or fall back locally in this phase.

Touches: new `packages/sdk/src/lease-session.ts`, `packages/sdk/src/index.ts`, possibly `client-data.ts` for streaming callbacks, and SDK tests.

Test-first acceptance: a fake transport test fails until one acquire can carry two sequential execs with distinct IDs and independent caps/timeouts; release happens exactly once; malformed trailers are transport errors; output cap metadata is not confused with child output.

### 4. Local embedder wiring and orchestrator shadow cutover — M — remote prerequisite

Scope: wire a single-host in-process node the way `examples/embedder` does, not the full unix-socket `@cell/standalone` product from #136. Configure a `term-seat` class (`terminal`/`linux-guest`, network `none`, explicit output cap, class timeout high enough for the lease bound), one or few slots, host gate measurements, in-memory node keys, live-inventory reconciliation, and the enrolled-worktree mapping. In the orchestrator, route every seat terminal command for an enrolled worktree through the lease-session API. If acquire or exec is refused/unavailable, return that error to the seat; never execute on the host as a fallback.

Touches: a production-shaped example or small public composition helper in cell (`examples/seat-shell/` is enough for the reference), plus orchestrator-side integration outside this repository.

Test-first acceptance: a real macOS end-to-end test acquires for a fixture worktree, runs two commands in one lease, observes a guest write on the host worktree, cannot read a canary outside the mount, cannot reach the network sentinel, enforces timeout and output cap, and leaves no container after release. Then shadow one seat before routing all seats.

### 5. Local rollout gate and hardening — L

Scope: formalize the real-macOS lane, complete the host-reach conformance probe (#113 sentinel: a listener bound to all host interfaces must be unreachable from a lease, and the internet too), measure VM startup/exec overhead, reconcile live units after crashes, run adversarial leases (fork bomb, memory pressure, disk fill within the known bind-mount limitation, proc/sys probing, network attempts), review the credential scan cost and false positives, and write the security-review addendum required before the new interactive kind is offered. If seats truly need network, design it under #170 as brokered allowlisted egress after this slice; do not attach the default VM network.

Touches: `packages/conformance/`, the chosen real-host runner configuration, `docs/security-review/`, backend hardening files as findings require.

Test-first acceptance: adversarial and conformance tests exist before hardening fixes and fail in the unsafe cases; the gate is green only when they pass on the real macOS host, no high-severity review finding is open, and a shadow soak has an agreed pass record. Full local seat cutover waits for this gate; remote development may proceed behind it.

Remote offload begins after the local rollout gate is defined; phases 6-12 may be developed behind that gate in the order below.

### 6. Remote transport wiring and node deployment — M

Scope: package the production transport wiring for each remote node: pinned HTTPS tRPC/SSE control, authenticated SSH forced commands, TLS/SSH key provisioning, control-credential issuance, rate limits, and shutdown behavior. Extend the SDK control client for `sandbox.offer`, while keeping operator drain separate. Represent the local in-process node and remote network nodes behind one candidate interface.

Touches: `packages/sdk/src/client-control.ts`, `client-dependencies.ts`, `client-ssh.ts`, SDK tests, `examples/seat-shell/`, `docs/embedding.md`; the actual service supervision and host deployment live outside this repository.

Test-first acceptance: failing concrete-transport tests prove pin mismatch refusal, malformed offer replies, unauthorized drain separation, SSH host-key pinning, forced-command argument discipline, and clean shutdown; a loopback deployment smoke test then acquires and releases through real HTTPS and SSH rather than in-process shortcuts.

### 7. Hardened `git-in` bundle import — L (#122)

Scope: implement the contract's terminal `git-in` path for imported snapshots. Accept exactly one advertised commit ref and byte-counted bundle, verify strict object integrity, support thin bundles only when prerequisites are already in that client's workspace object store, import without config/hooks/external filters, reject submodules/special entries/protected paths/unsafe links/credential content, publish the ready workspace atomically, and define safe refresh semantics for a reused lease.

Touches: `packages/node/src/data-plane/`, workspace provisioning/runtime code, `packages/executor/src/`, backend workspace interfaces as needed, `packages/sdk/src/client-data.ts` and archive/bundle writers, plus contract fixtures if a wire gap is found.

Test-first acceptance: the malicious-bundle corpus is written before implementation and every case fails closed; positive tests prove config/hooks/filters are not executed, strict fsck rejects corrupt objects, protected paths cannot enter the checkout, and a linux-real round trip reproduces the scanned source tree without exposing the orchestrator's `.git`.

### 8. `sync-out` export and quarantined write-back — L (#123)

Scope: implement terminal `sync-out` generation inside lease isolation with repository config, hooks, fsmonitor, external diff, textconv, and filters disabled. Define the node-controlled transfer commit needed for dirty shell writes. Add SDK `applyWriteBack`, which validates the complete structured reply and payload and imports objects only under `refs/cell/out/<lease>`, never working refs, `HEAD`, the index, or the working tree.

Touches: `packages/node/src/data-plane/`, workspace/runtime export machinery, `packages/sdk/src/client-data.ts`, a new SDK write-back module, SDK/node/conformance tests, and contract documentation only if the transfer-commit behavior requires a draft correction.

Test-first acceptance: failing tests show that uncommitted shell writes are absent until the transfer-commit design lands; afterwards a linux-real shell write round-trips through quarantine and can be validated/applied locally. Malformed bundles, truncated bodies, wrong byte counts, non-ancestor bases, protected paths, secret-looking content, and hook/config payloads never mutate the working tree or any ref outside `refs/cell/out/<lease>`.

### 9. Remote batching in the lease session — M

Scope: extend the phase 3 lease session for imported-snapshot custody: capture the scanned WIP snapshot under the per-worktree mutex, `git-in` before a batch, execute sequential commands, `sync-out` after the batch, quarantine, validate/apply, and release the mutex. Refresh or replace the remote mirror at batch boundaries according to phase 7 semantics. Surface import, exec, export, validation, and apply failures distinctly.

Touches: `packages/sdk/src/lease-session.ts`, the write-back module, `examples/seat-shell/`, and orchestrator-side integration outside this repository.

Test-first acceptance: a fake-transport test fails until file edits made between batches appear in the next imported snapshot; an end-to-end linux-real test proves a shell write returns only after validation, a conflicting local edit blocks apply by base mismatch rather than overwriting, and releasing the mutex cannot leave a later batch reading stale mirror state.

### 10. Multi-node placement with `runWithCandidates` — M (#131)

Scope: implement the pure candidate loop outside `runClient`, driven by placement profile v1. Inputs are an ordered candidate list, per-candidate operations, the requested kind/class, and profile flags including `retryAfterExec`; outputs are the selected authoritative result or the contract-mapped terminal refusal. Implement in-memory down marks, exact attempt accounting, pre-exec candidate advance, and the single post-exec retry rule. The orchestrator supplies local-first ordering or an explicit node requirement.

Touches: new `packages/sdk/src/run-with-candidates.ts`, SDK exports/tests, and orchestrator-side placement configuration outside this repository.

Test-first acceptance: table-driven pure tests fail before implementation for offer order preservation, disabled/draining/kind mismatch accounting, 60 s down marks, no retry of a final child result, no retry after execution bytes when `retryAfterExec` is unset, exactly one retry on a different node when it is set, and no re-placement after the retry sends execution bytes.

### 11. Shared-host admission policy — M

Scope: configure per-node `term-seat` classes and pools: one remote slot initially, explicit CPU/memory caps, conservative load/memory/swap thresholds, small client quotas, no GPU devices or hooks on the shared Linux GPU host, and operator drain/disable controls. Validate that the existing node admission code receives real measurements rather than static pass/fail verdicts.

Touches: `examples/seat-shell/` deployment configuration, node embedding glue outside this repository, `packages/node` only if measurement or drain behavior is missing, and conformance/real-host probes.

Test-first acceptance: fake measurements produce `LoadHigh`, `HostMemoryHeadroomLow`, `SwapHigh`, `ConcurrencyCap`, `CpuQuotaExhausted`, and `InferenceGuardClosed` in contract order before deployment tuning; real-host tests show admission refusal under load, one-slot enforcement, drain/disable behavior, and absence of GPU device visibility inside a lease.

### 12. Per-node deployment gate and end-to-end hardening — L

Scope: enable one node at a time behind explicit operator opt-in: local node first, then the second macOS node, then the shared Linux GPU host after #166 and its OS/backend gate. For each node, reconcile live inventory after crashes, measure import/export latency, run transport-loss drills, adversarial leases, write-back corpus tests, admission tests, and a shadow soak. Write the security-review addendum covering remote transport, malicious bundle/write-back, custody, and shared-host subordination.

Touches: `packages/conformance/`, real-host runner configuration, `docs/security-review/`, backend hardening files as findings require, and deployment runbooks outside this repository.

Test-first acceptance: the gate for a node is green only when its real mechanism passes adversarial and conformance evidence, no high-severity finding is open, remote transport loss never produces host execution or unvalidated write-back, a shadow soak passes, and the operator has explicitly enabled that node. No aggregate green may hide a per-node failure.

## Parallelism

After phase 0 fixes the backend interface and custody decisions, phase 1 can run in parallel with phase 3; phase 2 can use a fake backend while phase 1 uses the real CLI. Phase 4 needs phases 1-3, and phase 5 can start early but cannot close until phase 4 evidence exists. Remote transport wiring (6), `git-in` (7), `sync-out` (8), and pure placement (10) are separable once the custody decision is fixed; remote batching (9) needs 6-8, and multi-node cutover needs 9 and 10. Shared-host admission (11) can be developed against fake measurements and the Linux backend before the second macOS node is ready. Phase 12 is per-node and cannot close for a node until that node's real backend, transport, custody, and admission evidence exists. PTY attach (#127), `fs` (#126), terminal soak expansion (#125), restart survival, `@cell/standalone` (#136), and brokered egress (#170) remain off the critical path.

## Orchestrator integration contract

Logical API; transport may be the in-process adapter for the local candidate and must be the pinned HTTPS/SSH contract for remote candidates:

1. `acquireSeatLease({ worktree, ttlS, class: "term-seat", placement, workspace }) -> lease`: validate and canonicalize an enrolled worktree, scan it, and map it to `(client, workspaceKey)` out of band. `placement` carries `prefer: "local-first"` or an explicit logical node requirement, plus `retryAfterExec` (default false). Logical node labels are operator configuration, never hostnames, network addresses, or host paths. `workspace` is `{ mode: "local-bind" }` or `{ mode: "imported-snapshot" }`; local bind is valid only for the local node, and every remote lease uses an imported snapshot. A mismatched placement/workspace pair is refused before acquire.
2. In local-bind mode, mount the enrolled directory read-write at `/workspace` with `.git` masked inside the guest. No other host directory is mounted. `HOME` and temporary directories are guest-local. Host paths never appear in client-controlled fields.
3. In imported-snapshot mode, acquire does not make the remote mirror authoritative. The lease session captures/imports under the per-worktree batch mutex, executes the batch, exports, quarantines, validates, applies or refuses write-back, and then releases the mutex. The orchestrator-side worktree remains the source of truth.
4. `execInSeatLease(lease, { argv, cwd, env, stdin?, timeoutS, outputMaxBytes, onStdout?, onStderr? }) -> result`: `argv` is an argument vector with no implicit shell interpolation; `cwd` is workspace-relative; `env` is an explicit allowlisted map, never inherited host environment. At most one exec is live. The node enforces timeout and combined output cap. Result is `{ rc, secs, timedOut, outputLimited }` plus streamed or bounded collected stdout/stderr. Distinguish `refused(reason)` and `transport` from an authoritative child `rc`.
5. `renewSeatLease(lease, ttlS)` before expiry for a still-active seat. Renewal replaces the exec token and never extends beyond the class absolute bound. `releaseSeatLease(lease, outcome?)` is idempotent; release or expiry kills the whole isolation unit and all lease processes.
6. Failure semantics are strict. Before execution request bytes are sent, placement may try the next candidate. After they are sent, `transport` or `preempted` means the command may have run: surface uncertainty, discard/replace the remote mirror, never reuse that lease, and retry at most once on a different node only when the profile set `retryAfterExec`. Transport loss during `sync-out` discards all partial bytes and causes no local mutation. A release failure never rewrites an authoritative result and never triggers host execution. Under no acquire, exec, import, export, validation, or transport failure does the orchestrator execute the command on the host.
7. Because local worktrees and remote write-back are writable by untrusted code, every later host-side read or Git operation treats them as adversarial: no repository hooks, repository configuration, fsmonitor, external filters, or path completion are executed or trusted from them. The write-back path always goes quarantine ref, orchestrator validation, then controlled apply.

## Interim orchestrator hardening available today

This is not a cell lease and does not provide VM or kernel isolation. It is still better than today's write-only confinement while the backend is built. Generate a per-command temporary directory with `mktemp -d`, canonicalize paths with `realpath`, pass them to `sandbox-exec` with `-D` rather than interpolating them into the profile, set `TMPDIR` to that directory, and use a deny-by-default SBPL profile that denies all network, permits process execution and metadata needed for path resolution, allows content reads only from system/toolchain paths needed by the command, and allows writes only inside the canonical worktree, the per-command temporary directory, and standard output/error devices.

Because the profile grants no `file-read-data` under `$HOME`, secret contents in home or daemon storage are denied unless an explicit toolchain grant names a non-secret subdirectory. Keep the existing write confinement, never pass cloud or model credentials in the command environment, and treat any command needing network or a home-resident toolchain as refused rather than widening the profile with all of `$HOME`. This stopgap never becomes a placement candidate and never substitutes for a cell lease.
