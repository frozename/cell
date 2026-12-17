# Seat shells in cell leases on macOS

Status: plan, 2026-12-17. Scope: the orchestrator's non-interactive seat shell commands on one Apple-silicon macOS host. This plan deliberately does not require PTY attach, `fs`, `git-in`, `sync-out`, restart survival, or brokered egress.

## Backend decision

Choose `linux-guest` backed by Apple's `container` CLI, with one lightweight Linux VM per lease.

Why this is the shortest safe path:

- It is the flavour already assigned to `terminal` and `agent` on macOS by ADR 0003 and narrowed by ADR 0004. Using it for seat shells does not require reversing the host-kernel terminal prohibition.
- Apple `container` gives each container its own VM. Read confinement is strong because the guest sees only explicit virtiofs/bind mounts. Mount exactly the task worktree at `/workspace`; no `$HOME`, daemon state, credential directories, or unrelated checkout is present to the guest at all.
- Current Apple `container` releases support `--network none`, independent isolated networks, `container exec` with cwd/user/env/stdin, CPU and memory limits, labels, and forced deletion. A seat class can therefore start with runtime network `none`, which is the strongest form of limited egress and the only terminal network policy in contract v1.
- It avoids the hardest parts of #138: provisioned `_llsbx` users, sudoers-scoped launchers, per-slot process reset, an RSS watchdog, loopback port partitioning, and a generated host-kernel SBPL boundary. Those are all still needed before `darwin-native` can serve even `check` or `build`, and ADR 0003 forbids terminal-like work there.
- Running the existing Linux Podman backend inside Lima or `podman-machine` reuses code, but adds a second VM lifecycle, a shared guest kernel across leases, another workspace-mounting boundary, and a second transport/inventory problem. It is weaker and not shorter once orchestration is counted.

Risks that must stay explicit:

- Apple `container` is young and must be pinned and probed. It is not present on every macOS host. The probe fails closed; there is no Podman, Lima, or host fallback for seats.
- Linux guests cannot run macOS-only tools. Such commands must fail rather than fall back to the host.
- A read-write host bind makes every working-tree file available to the workload, including credential files left in it. Before mounting, scan the worktree with the existing filename and content rules and refuse on a hit. `.git` is not part of the first slice's guest view: the backend masks or over-mounts it and fails closed if it cannot prove that protection. Git stays with the orchestrator outside the lease until hardened `git-in` exists. After the first command, the orchestrator must still treat the worktree as untrusted.
- A host bind has no per-lease disk or inode quota. A disk fill can consume host free space until a copy/volume-backed workspace or an applicable host quota mechanism lands. Memory, CPU, pid, timeout, and output limits are still enforced.
- VM startup adds latency to the first command in a lease. Reuse the lease for the seat's commands in that worktree until expiry or release; do not create one VM per command.
- `none` blocks package installation and other network-dependent shell commands. Do not weaken it opportunistically; brokered/allowlisted egress is stage C4 (#170), not part of the first seat slice.

This is a narrow first slice of stage C5 (#171), not the whole macOS backend programme. The Linux production gate (#166) is not a code dependency here, but its evidence bar is: no new flavour or interactive kind is generally offered before real-host adversarial evidence and a security-review addendum pass.

## Dependency-ordered phases

### 0. Decision record, runtime pin, and failing real-host spike — S

Scope: write the next ADR (issue #111's number is stale because ADR 0008 is already used) selecting Apple `container` for `linux-guest` seat shells and recording the direct-worktree custody, `.git` masking, credential-scan, and disk-quota decisions. Pin a minimum CLI version and the Linux image digest procedure. Add the opt-in real-macOS test lane skeleton proposed by #115 and the network-none sentinel case proposed by #113.

Touches: `docs/adr/`, `docs/contracts/sandbox-v1.md` section 8 links if the ADR closes any, `packages/backends/test/darwin-real/`.

Test-first acceptance: the real-macOS probe test asserts that a `linux-guest` backend is available and fails by assertion against today's `pendingBackend`; the spike records whether `create`, `start`, `exec`, `stop`, `delete`, `--network none`, bind mounts, a `.git` mask or over-mount, stdin, and output streaming behave as required. No production implementation in this phase.

### 1. Apple-container `linux-guest` backend core — L

Scope: implement `IsolationBackend` for `linux-guest`. Probe the exact CLI and host support; create one labelled VM/container per lease with the pinned image, `--network none`, no published ports or sockets, no SSH-agent forwarding, a read-only root, bounded tmpfs scratch, CPU and memory limits, a proven pid limit or a probe refusal, exactly one workspace bind, and a proven `.git` mask or over-mount inside the guest. Implement streamed `container exec`, cwd validation, explicit env, stdin EOF, cancellation, unit kill, forced deletion, labels for live inventory, and idempotent cleanup. Do not implement dependency prepare, workspace reuse, or a fallback mechanism.

Touches: new `packages/backends/src/darwin/linux-guest/` modules, `packages/backends/src/darwin/index.ts`, `packages/backends/src/index.ts`, unit tests under `packages/backends/test/darwin/`, real-host tests under `packages/backends/test/darwin-real/`.

Test-first acceptance: fake-`container` tests fail on missing/incorrect argv and cleanup before implementation; the real-host lane then proves that a file outside the single bind cannot be read, `.git` is absent inside the guest while remaining intact on the host, a write appears only in the mounted fixture worktree, a network sentinel cannot be reached, timeout/cancellation leaves no lease process, and release deletes the VM.

### 2. Terminal-kind external-workspace vertical slice — M

Scope: add an explicitly embedder-opt-in `external` workspace mode for `terminal` leases. The embedder maps an authenticated `(client, workspaceKey)` to a canonical enrolled worktree path out of band; no host path enters the wire contract. The workspace is ready at grant after the embedder's pre-mount scan; sync/GC never re-scans, mutates, adopts, quarantines, or deletes it, and the backend receives it as its only bind. Permit `terminal` provisioning only in this mode and only when `linux-guest` is available. Grant only `hello`, `version`, `probe`, `exec`, and `run`; omit `prepare`, `git-in`, `sync-out`, `fs`, `attach`, and initially `signal`. Keep the existing one-live-exec rule.

Touches: `packages/executor/src/exec/types.ts`, `packages/executor/src/lease/runtime.ts`, `packages/node/src/node-service/types.ts`, `workspace-provision.ts`, `runtime-registry.ts`, `handlers.ts`, and their tests. No contract schema change is expected because the contract already permits a node-provisioned ready workspace, but the ADR must say so explicitly.

Test-first acceptance: with the flag off, `terminal` acquire fails by assertion with `KindNotOffered`; with it on, a fake backend receives the exact enrolled path and exec starts without any sync/import verb; GC does not remove the external tree; unimplemented verbs are refused; release/expiry terminates the unit.

### 3. SDK lease-session surface — M

Scope: export a small lease-session API separate from one-shot `runClient`: acquire a named class/kind, connect, discover, renew, execute sequential commands on one lease, and release. It validates contract versions and trailers, generates fresh exec IDs, enforces per-call timeout and output cap, keeps at most one exec in flight, returns structured refusal/transport errors, and either streams through callbacks or collects bounded output. It does not sync, import, export, or fall back locally.

Touches: new `packages/sdk/src/lease-session.ts`, `packages/sdk/src/index.ts`, possibly `client-data.ts` for streaming callbacks, and SDK tests.

Test-first acceptance: a fake transport test fails until one acquire can carry two sequential execs with distinct IDs and independent caps/timeouts; release happens exactly once; malformed trailers are transport errors; output cap metadata is not confused with child output.

### 4. Local embedder wiring and orchestrator shadow cutover — M

Scope: wire a single-host in-process node the way `examples/embedder` does, not the full unix-socket `@cell/standalone` product from #136. Configure a `term-seat` class (`terminal`/`linux-guest`, network `none`, explicit output cap, class timeout high enough for the lease bound), one or few slots, host gate measurements, in-memory node keys, live-inventory reconciliation, and the enrolled-worktree mapping. In the orchestrator, route every seat terminal command for an enrolled worktree through the lease-session API. If acquire or exec is refused/unavailable, return that error to the seat; never execute on the host as a fallback.

Touches: a production-shaped example or small public composition helper in cell (`examples/seat-shell/` is enough for the reference), plus orchestrator-side integration outside this repository.

Test-first acceptance: a real macOS end-to-end test acquires for a fixture worktree, runs two commands in one lease, observes a guest write on the host worktree, cannot read a canary outside the mount, cannot reach the network sentinel, enforces timeout and output cap, and leaves no container after release. Then shadow one seat before routing all seats.

### 5. Rollout gate and hardening — L

Scope: formalize the real-macOS lane, complete the network-none conformance probe, measure VM startup/exec overhead, reconcile live units after crashes, run adversarial leases (fork bomb, memory pressure, disk fill within the known bind-mount limitation, proc/sys probing, network attempts), review the credential scan cost and false positives, and write the security-review addendum required before the new interactive kind is offered. If seats truly need network, design it under #170 as brokered allowlisted egress after this slice; do not attach the default VM network.

Touches: `packages/conformance/`, `.github/workflows/` or the chosen real-host runner configuration, `docs/security-review/`, backend hardening files as findings require.

Test-first acceptance: adversarial and conformance tests exist before hardening fixes and fail in the unsafe cases; the gate is green only when they pass on the real macOS host, no high-severity review finding is open, and a shadow soak has an agreed pass record. Full seat cutover waits for this gate.

## Parallelism

After phase 0 fixes the backend interface and custody decision: phase 1 can run in parallel with phase 3; phase 2 can use a fake backend while phase 1 uses the real CLI; the conformance sentinel, real-lane provisioning, threat-model review, and orchestrator adapter design can proceed in parallel. Phase 4 needs phases 1–3. Phase 5 can start early but cannot close until the phase 4 evidence exists. PTY attach (#127), `fs` (#126), terminal soak expansion (#125), `git-in`/`sync-out`, restart survival, `@cell/standalone` (#136), and brokered egress (#170) are not critical path for non-interactive seat shell commands.

## Orchestrator integration contract

Logical API; transport may be the in-process adapters first and the pinned HTTPS/SSH contract later:

1. `acquireSeatLease({ worktree, ttlS, class: "term-seat" }) -> lease`: validate and canonicalize an enrolled worktree, scan it, map it to `(client, workspaceKey)` out of band, acquire one `terminal`/`linux-guest` lease, and mount that directory read-write at `/workspace` with `.git` masked inside the guest. No other host directory is mounted. `HOME` and temporary directories are guest-local. Host paths never appear in client-controlled fields.
2. `execInSeatLease(lease, { argv, cwd, env, stdin?, timeoutS, outputMaxBytes, onStdout?, onStderr? }) -> result`: `argv` is an argument vector with no implicit shell interpolation; `cwd` is workspace-relative; `env` is an explicit allowlisted map, never inherited host environment. At most one exec is live. The node enforces timeout and combined output cap. Result is `{ rc, secs, timedOut, outputLimited }` plus streamed or bounded collected stdout/stderr. Distinguish `refused(reason)` and `transport` from an authoritative child `rc`; do not retry a command that may have started.
3. `renewSeatLease(lease, ttlS)` before expiry for a still-active seat. Renewal replaces the exec token and never extends beyond the class absolute bound.
4. `releaseSeatLease(lease, outcome?)` once per worktree lease, idempotently. Release or expiry kills the whole VM and all lease processes. Transport loss kills the active exec; the orchestrator then releases the lease rather than reusing it. The only intended persistent state is the worktree's file content.
5. Because the worktree is writable by untrusted code, every later host-side read or Git operation treats it as adversarial: no repository hooks, repository configuration, fsmonitor, external filters, or path completion are executed or trusted from it. Prefer validating and applying write-back from a clean copy when the orchestrator can do so.

## Interim orchestrator hardening available today

This is not a cell lease and does not provide VM or kernel isolation. It is still better than today's write-only confinement while the backend is built. Generate a per-command temporary directory with `mktemp -d`, canonicalize paths with `realpath`, pass them with `-D` rather than interpolating them into the profile, set `TMPDIR` to that directory, and invoke `sandbox-exec -D WORKTREE=<canonical-worktree> -D SEAT_TMP=<canonical-temp> -f seat.sb <argv...>` with a deny-by-default profile like:

```sbpl
(version 1)
(deny default)
(deny network*)

(allow process-exec*)
(allow process-fork)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow sysctl-read)

(allow file-map-executable)
; Metadata remains broadly visible so path resolution and stat work; content does not.
(allow file-read-metadata)
(allow file-read-data
  (literal "/")
  (literal "/etc")
  (literal "/tmp")
  (literal "/var")
  (literal "/private")
  (subpath "/usr/bin")
  (subpath "/usr/lib")
  (subpath "/usr/libexec")
  (subpath "/usr/share")
  (subpath "/bin")
  (subpath "/sbin")
  (subpath "/System")
  (subpath "/Library/Frameworks")
  (subpath "/Library/Developer")
  (subpath "/private/var/db/dyld")
  (subpath "/var/db/dyld")
  (literal "/dev/null")
  (literal "/dev/urandom")
  (literal "/dev/random")
  (literal "/dev/stdin")
  (literal "/dev/stdout")
  (literal "/dev/stderr")
  (literal "/dev/tty"))

; Render this line only for a trusted toolchain root outside home, when needed:
; (allow file-read-data (subpath (param "TOOLCHAIN_ROOT")))

(allow file-read* file-write*
  (subpath (param "WORKTREE"))
  (subpath (param "SEAT_TMP")))
(allow file-write-data
  (literal "/dev/null")
  (literal "/dev/stdout")
  (literal "/dev/stderr")
  (literal "/dev/tty"))
(allow file-ioctl (literal "/dev/tty"))
```

Because the profile uses `deny default` and grants no `file-read-data` under `$HOME`, secret contents in home or daemon storage are denied unless an explicit toolchain grant names a non-secret subdirectory. `deny network*` covers inbound, outbound, and Unix-socket connects. Keep the existing write confinement, never pass cloud or model credentials in the command environment, and treat any command needing network or a home-resident toolchain as refused rather than widening the profile with all of `$HOME`.
