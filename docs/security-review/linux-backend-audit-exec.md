# Linux rootless Podman backend: exec path audit

- Original review: `61f0cd4bdff7907e6fdeef8918c4b311a21cba8b`.
- Re-checked against `origin/main`: `8e3e3f266db61cbd0953ffd491a5459e999daf43`.

Method: static reading only. Nothing was executed, and no Podman, container or test run backs any
claim below. Paths are relative to `packages/backends/src/linux/` unless prefixed. Between the two
revisions the exec path files (`exec-wrapper.ts`, `exec-env-file.ts`, `execution.ts`,
`environment.ts`, `cleanup.ts`, `teardown.ts`) did not change, and the changes in `backend.ts`,
`container.ts` and `process.ts` touch no finding. The re-check corrected severity and reach for
findings 1 to 4 and the stdin remark in finding 16. Finding IDs are unchanged.

Files read: `exec-wrapper.ts`, `exec-env-file.ts`, `execution.ts`, `container.ts` (lifecycle, reap,
stop and scan), `backend.ts` (`spawnLease`, `spawnIn`, `spawnInStream`, `prepareExecution`,
`directProcessControls`), `lease.ts`, `process.ts`, `cleanup.ts`, `environment.ts`, `metrics.ts`,
`teardown.ts`, the exec schema in `packages/contract/src/schemas/data-plane.ts`, and
`needsWholeUnit` and `runStructuredExec` in `packages/executor/src/exec/core.ts`.

## Terms

- Whole-unit kinds are `check` and `build` (`needsWholeUnit`). The unit is reaped by Podman stop
  and start after every exec.
- Marker-scan kinds are `terminal` and `scratch`. One invocation is stopped by the marker scan in
  `cleanup.ts`.
- The lease path is the node service path: `runStructuredExec` calls `spawnLease` through the lease
  handle (`lease.ts`). The executor owns the timeout, the output cap and the stop on this path.
- The direct path is `spawnIn` and `spawnInStream` on the backend, which enforce their own deadline,
  output cap and abort handling. The node service does not call them; embedders and tests can.

## Summary

No HIGH finding was confirmed by reading. Every finding below needs a runtime test before it is
treated as proven. The input and argv/env injection surface was tight (see "Looked fine").

| ID  | Severity      | Reach                                                  | Status               |
| --- | ------------- | ------------------------------------------------------ | -------------------- |
| 1   | MED           | Lease and direct paths, marker-scan kinds              | Open                 |
| 2   | MED           | Direct path only, marker-scan kinds                    | Open, reach narrowed |
| 3   | MED           | Direct path; backend-level release with lease-id reuse | Open, reach narrowed |
| 4   | LOW (was MED) | Concurrent execs on a whole-unit lease                 | Open, downgraded     |
| 5   | LOW           | Lease and direct paths                                 | Open                 |
| 6   | LOW           | Lease and direct paths                                 | Open                 |
| 7   | LOW           | Direct path; lease path on client exit                 | Open                 |
| 8   | LOW           | Lease and direct paths                                 | Open                 |
| 9   | LOW           | Lease and direct paths                                 | Accepted limitation  |
| 10  | LOW           | Lease and direct paths                                 | Open                 |
| 11  | LOW           | Lease and direct paths                                 | Open                 |
| 12  | LOW           | Direct path only                                       | Open                 |
| 13  | LOW           | Lease and direct paths                                 | Open                 |
| 14  | LOW           | Lease and direct paths                                 | Open                 |
| 15  | LOW           | Lease and direct paths                                 | Open, hardening      |
| 16  | LOW           | Wire schema and direct path                            | Open, partly bounded |
| 17  | LOW           | Operator allowlist                                     | Open, documentation  |

## Dispositions

Reproduction detail for open findings is deliberately not recorded here. The fix owner reconstructs
it from the cited code.

1. **Marker-scan stop can miss processes (MED, open).** The scan in `cleanup.ts` finds an
   invocation's processes by its marker and then walks their children. A process that has left that
   tree and carries no marker is not found, yet the scan can report the stop as proven. The first
   write-up cited the direct-path controls (`directProcessControls`); the service path is the lease
   path, where the executor calls the lease handle's stop on timeout, abort and failure, reaching
   `stopExecution`, `stopInvocation` and `scanInvocation`. The scan is the same on both paths and the
   gap applies to both. A normal exit runs no scan for these kinds. Limitation: a survivor stays in
   the unit until reap or release, which kill everything, so exposure is bounded by the lease
   lifetime, the unit's confinement and its resource limits. Whole-unit kinds and release are not
   affected. Direction: do not report "proven" unless the unit has no non-init process outside the
   management group, or stop the whole unit for every kind. Needs a runtime test.
2. **Early client exit can weaken the scan (MED, open, reach narrowed).** `onExit` moves the
   invocation to `exited` before `afterExit` runs, and `stopInvocation` requires the marker only
   while the state is `launched`. That matters only on the direct path with an abort signal, because
   only there does an abort kill the Podman client. `spawnLease` passes no signal or `afterExit` to
   the client, and the executor stop runs while the client is alive, so the lease path keeps
   `launched` and the required-marker mode. It also needs a marker-scan kind and an abort in the
   short window before the in-container process appears. Direction: derive "require" from "was
   launched", not from the current state.
3. **Exec and release race (MED, open, reach narrowed).** `prepareExecution` does not check that the
   lease is known, closing or being torn down, and `release` does not cancel pending invocations. On
   the lease path the lease handle's closed flag is set before release starts and `spawnLease` checks
   it before `markLaunched`, so an exec pending during a handle-initiated release is refused. The
   remaining exposure is a release issued directly on the backend (`killUnit`, `releaseUnit`), and
   the direct path, which has no such check. Harm needs a lease id to be re-created while the stale
   exec is pending; this review found no id reuse. The retirement of the new lease described in the
   first write-up applies to the direct path only: on the lease path the handle ignores a stop for an
   unknown exec id. Direction: refuse in `prepareExecution` for unknown or closing leases, and cancel
   pending invocations at the start of `release`.
4. **Scratch proof gap (LOW, was MED, open).** An exec awaits `assertScratchProven` and then writes
   its env file before launch. Reap calls `cancelInvocations` on entry, so an exec already pending
   when a reap begins is cancelled and `markLaunched` refuses it. What remains is an exec that
   registers after the reap begins but before the reap installs its new proof, then launches after
   the restart and before the new check settles. It needs concurrent execs on one whole-unit lease and
   a narrow timing window. A reap also stops a concurrent exec on the same unit, by design. Direction:
   re-await the proof immediately before launch, or serialize execs per lease.
5. **Env file lifetime (LOW, open).** Env values stay on disk, in a 0600 file in a 0700 directory,
   until the Podman client exits. A host crash leaves files behind and nothing sweeps the directory
   at startup. Credential-looking values are already rejected. Direction: sweep at startup, remove
   once the exec has started, and log removal failures by path only.
6. **Directory mode not enforced (LOW, open).** `mkdir` applies its mode only to a directory it
   creates, so a pre-existing `exec-env` directory keeps its mode. Contents stay protected by the
   file mode; names may be listable. Direction: check or set the mode after `mkdir`.
7. **`exited` before the stop is proven (LOW, open).** The state moves to `exited` when the client
   exits or the launch fails, while the in-container process may live on. Workspace sync counts only
   `pending` and `launched`, so it can start in that window. Marker-scan kinds do not stop on
   non-abort errors. Direction: move to `exited` only after the stop is proven or the unit released.
8. **Inherited cgroup file descriptor (LOW, open).** The wrapper opens `memory.peak` on fd 4 and the
   workload inherits it; only fd 3 is closed for the workload. Whether the open succeeds depends on
   cgroup delegation. The metric is diagnostic. Direction: close fd 4 for the workload.
9. **Wrapper shares the workload's user (LOW, accepted limitation).** Metrics, the streams-closed
   flag and the exit code come from a shell the workload can influence. They are documented as
   diagnostic and must not drive a decision. Direction: keep a test that no decision depends on them.
10. **Client kill is a single SIGTERM (LOW, open).** There is no escalation and no wait for exit, so a
    stuck client can hold the env file and its pipes. The in-container stop is separate. Direction:
    escalate after a grace period and wait for exit.
11. **Readers not cancelled on a retire error (LOW, open).** When cleanup reports "slot must be
    retired", `finishStream` rejects before outputs are closed and readers cancelled. Direction:
    close and cancel in `finally`.
12. **Output cap flag and direct-path kill (LOW, open).** The cap flag is also set when output is
    exactly the cap, and on the direct path the process is not stopped at the cap; output is drained
    and discarded in bounded memory until exit or timeout. The lease path sets the cap to infinity and
    leaves counting and cancellation to the executor, which was not reviewed here. Direction: flag
    only on excess and stop the exec at the cap on the direct path.
13. **Unbounded bookkeeping (LOW, open).** Settled `invocations` entries live until release, and
    `retiredLeases` has no removal under `packages/backends/src`. An `invocations` map can also be
    created for a lease with no unit. Growth is per exec and per retired lease. Direction: prune
    settled entries and clean up on failed preparation.
14. **Deterministic invocation marker (LOW, open).** The marker is derived from the exec id alone, so
    anyone who can choose or learn another exec id on the same lease can predict it. Same user, same
    lease, so the value is low. It matters more if ids are reused across leases. Direction: derive it
    from a per-launch random value held in `InvocationState`.
15. **Flag parsing before the container name (LOW, open, hardening).** The Podman `exec` argv puts
    client argv after the container name and wrapper. Safety against option-shaped client elements
    relies on Podman not parsing options after the first positional. That was not verified here.
    Direction: add `--` before the container name and a test with an option-shaped first element.
16. **Size bounds (LOW, open, partly bounded).** The wire schema bounds `stdin` by the inline limit
    (`inlineBase64`). It sets no bound on argv length, env count or env value length, so a large env
    value writes a large host file per exec. Any transport-level request limit belongs to the
    embedder and was not reviewed. Direct-path stdin streams are bounded only by backpressure.
    Direction: cap env bytes, count and value length in `ExecArgsSchema`, and cap direct-path stdin.
17. **Shell-behaviour variables (LOW, open, documentation).** The reserved list protects the Podman
    client. If an operator allowlists variables that change shell or runtime behaviour inside the
    sandbox, the wrapper and the workload are both affected. The effect stays inside the sandbox.
    Direction: document that the allowlist must not include such names, or reserve them.

## Answers to the five questions

1. Injection. No path found that alters the Podman command line, adds options or breaks quoting.
   Podman is spawned as an argv array with no host shell. The only shell is the fixed wrapper, whose
   variable parts are quoted positional parameters. Env names match `^[A-Za-z_][A-Za-z0-9_]*$`, exec
   ids are validated, `cwd` passes `containerCwd`, and argv and values reject NUL. Values also reject
   line breaks (`isAllowedCommandEnvironment`), so an env-file line cannot be split or turned into a
   bare-name import. Residual: finding 15, and finding 16 for size.
2. Secrets. Client env values never go in Podman argv; only the env-file path does. The invocation
   marker is a hash, not a secret. The Podman client environment is the fixed base plus that hash.
   Credential content in argv, cwd and env values is rejected by `ExecArgsSchema`, and validation
   errors do not echo values. Env files are 0600, created exclusively, and removed on the failure
   paths and on client exit. Weak points: findings 5 and 6. Command argv is visible in host process
   listings by design, after credential screening.
3. Containment. Release and the whole-unit reap kill every process in the unit. Marker-scan kinds do
   not give that guarantee (findings 1, 2, 7). When a scan or restart cannot be proven the lease is
   retired, which is fail-closed. Host-side client kill is weak (findings 10, 11).
4. Output and stdin. Output is capped across stdout and stderr together and drained after the cap, so
   host memory stays bounded on the direct path; the lease path delegates to the executor. Wire stdin
   is bounded by the inline limit. Findings 11, 12 and 16 apply.
5. Concurrency. Duplicate exec ids are rejected synchronously before any await, and ids stay burned
   until release. Workspace sync is blocked while an invocation is `pending` or `launched`. Races
   remain between exec and release or reap: findings 3, 4 and 7.

## Looked fine

- Podman exec argv is built as an array; user data follows `--workdir`, `--env-file`, or the
  container name and the quoted wrapper positionals.
- `--user=1000:1000` is fixed. The invocation variable is reserved and cannot be set by the client.
- The allowlist is validated at construction: names must match the env regex and not be
  host-affecting.
- Env file: random name, exclusive create, mode 0600, confined I/O, sorted, newline and NUL rejected.
- The wrapper removes its temp directory on exit; failed `mktemp` or `mkfifo` exits 125.
- `invocationCleanupScript` handles `pid 1`, the management process group and zombies, escalates
  TERM then KILL, and re-checks afterwards.
- Failed cleanup retires the lease instead of reporting success.
- Podman failure text is truncated, and backstop log lines contain no command data.

## Limitations

- Runtime behaviour: nothing was run. No test, probe or Podman invocation supports any finding.
- Podman's own parsing of `--env-file` and `exec` arguments, and its persistence of exec-session
  environment, were assumed, not checked.
- The executor's output counting, cancel and timeout on the lease path, and the callers that choose
  `execId`, `leaseId` and stdin, were read only as far as needed to place each finding on a path.
- `confinedIO`, `safeLeaseName`, `hasNoCredentialContent` internals, the workspace gate and quota
  code.
- Container image contents, seccomp, ptrace scope, cgroup delegation and the kernel.
- The Darwin backend, fetch, dependency-prepare and workspace-sync units, and the registry proxy.
- Exit-code integrity: the code is produced by a shell inside the sandbox, so a workload can
  influence it. This is inherent to the design; no decision on it was reviewed.
