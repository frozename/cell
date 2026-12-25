# Deferred whole-unit reap for check and build units

Status: design proposal for issue #72. Phase 0 of the rollout in section 6 is implemented by #253:
the `CELL_REAP_TIMINGS` stage timers and the single-exec and sequential end-to-end reports. Its
results are in section 3.5. The cost of the leaf path, which phase 1 waits for, is measured by the
`CELL_LEAF_TIMINGS` timers and the scenario of section 3.6, whose results are still to be filled in.
Phases 1 to 4 are not implemented. Scope: the Linux Podman backend
(`packages/backends/src/linux`). The measured timings are in section 3.5, and section 4 repeats
some of them; the other timings quoted below come from constants in the code.

## 1. Current behaviour

A `check` or `build` exec ends with a whole-unit reap, on the critical path of the exec response:

- `needsWholeUnit` (`packages/executor/src/exec/core.ts`) is true for `check` and `build`. For
  these kinds `ContainerLifecycle.usesInvocationGate` (`container.ts`) is false, so `execCommand`
  (`execution.ts`) gives the exec wrapper an empty leaf name. The exec still runs behind
  `EXEC_WRAPPER`, but the wrapper does not wait for a per-invocation cgroup leaf and none exists.
- An exec that arrives through the node is supervised by `runStructuredExec` (`core.ts`). For these
  kinds it calls `unit.kill()` however the exec ended (`killOnEnd`, or `watchCancellation` on a
  cancellation), and the result waits for that call. `stopLease` (`executions.ts`) turns it into a
  reap. An exec run directly on the backend (`spawnIn`, `spawnInStream`) reaches the same reap
  through `stopExecution`, called from `afterExit` and on any failure or abort after launch. Both
  run `reap` inside `provenCleanup`; a reap failure retires the lease and fails the exec.
- `ContainerLifecycle.reap` (`container.ts`) runs under the per-lease teardown queue
  (`teardown.ts`). It cancels invocations and any workspace batch, then `restartUnit`: fence
  invocation leaves, `podman stop --time 0` (2 s bound), clear stopped-unit cgroup leaves,
  `podman start` (5 s bound). Between the stop and the clearing, `restartUnit` also waits for exec
  clients to exit, but only for the other kinds: `needsWholeUnit` skips that wait for `check` and
  `build`. The reap publishes a scratch proof promise and starts `checkScratchMounts` (10 s bound)
  that the next exec awaits through `assertScratchProven` (`executions.ts`, `prepareExecution`).
- Terminal and scratch-style execs already avoid this. Their wrapper gets a leaf name, so it waits
  until the process is in its own cgroup leaf. `InvocationBoundary.stop` then writes
  `cgroup.kill` to the leaf and polls `cgroup.events` until `populated 0`
  (`InvocationCgroup.killAndProve`), checking Yama `ptrace_scope >= 1` before and after. With the
  opt-in `invocationFreezeKill`, a kernel without `cgroup.kill` gets the `FREEZE_KILL` script
  instead: freeze the leaf, send SIGKILL to each member, thaw. The boundary is enabled only when
  `probeInvocationBoundary` passes (`invocationGateSupported`, `backend.ts`).

Check and build keep the whole-unit reap because it gives two guarantees together: no workload
process survives, and `/tmp` and `/home/sandbox` start empty for the next exec.

## 2. Proposal

Split the reap into two obligations with different deadlines:

1. Before the response returns (kill and prove): every process the exec started is dead, proven
   from the host. Nothing of the workload can run or write `/workspace` after the response.
2. Before the next exec starts (reset): the whole-unit stop and start, scratch proof included.
   It is done lazily at the next admission, and is skipped when the lease is released first,
   because release already removes the unit and its tmpfs volumes (`release`, `remove`).

If the kill-and-prove step cannot be completed, fall back to today's inline reap. The design never
returns a response on weaker evidence than today's reap gives for process liveness.

## 3. Answers to the design questions

### 3.1 Proof of "no survivors" without a restart

Option A (recommended): run check and build behind the same gate and leaf as terminal execs.

- `usesInvocationGate` would stop excluding `check` and `build` when the deferred reap is enabled
  for the lease. `execCommand` then passes the wrapper a leaf name, and `InvocationBoundary.place`
  moves the `podman exec` root into `invoke-<uuid>` under the unit's cgroup.
- The wrapper does not start the workload until `/proc/self/cgroup` shows the leaf. A forked
  descendant inherits the leaf. So no workload code runs outside the leaf, and the placement
  verification (`verifyPlacement`, the `PLACE` script) fails closed if the root cannot be proven
  in the leaf.
- At exec end, `InvocationBoundary.stop` does what it does for terminals: abort pending placement,
  wait for placement and any reclamation to settle, require `verified`, write `1` to `cgroup.kill`
  (or run the opt-in freeze-and-kill of section 1), poll `cgroup.events` for `populated 0`, re-read
  `ptrace_scope`, read the leaf's CPU counter if the exec has not recorded it yet, then `rmdir` the
  leaf. Only a result of `proven` counts. That is the evidence that nothing of the workload can run
  before the response returns: the leaf is empty and removed, and the workload had no other cgroup
  to be in. A leaf that the exec's own exit already removed as empty (`reclaimEmpty`) needs no kill:
  the stop then only checks `ptrace_scope`.
- The Yama `ptrace_scope >= 1` requirement stays. It is part of the existing boundary proof and is
  checked at probe time and around each kill.

Option B (rejected): kill the unit's own cgroup except init. `cgroup.kill` on the unit cgroup
kills every process in it, including the `--init` process and the `sleep infinity` entrypoint
(`podman-dialect.ts`). Excluding them would mean moving pid 1 and the entrypoint
into a sibling cgroup, which changes the unit's accounting and has no precedent in this code. It
would also need a new proof of what remains. Option A reuses a boundary that already has a probe
and tests.

Fail-closed fallback, in order:

1. Placement was not verified, the host gate is unsupported, or `ptrace_scope` is unreadable or
   below 1: do not use the leaf for this lease. The exec runs as today, with an inline reap.
2. `killAndProve` returns `unproven`, the stop deadline expires, or leaf removal fails: run
   today's inline `reap` before returning. If that also fails, the existing `provenCleanup`
   retires the lease and the exec fails, as now.
3. Any doubt about the boundary after the response (a late placement error, an invalidated unit
   cgroup after `podman start`) marks the unit dirty-unproven. Admission then treats it as
   needing an inline reap with the same semantics as today.

Behaviour that must change for check and build under Option A, and needs tests:

- `stopInvocation` rejects check and build leases ("lease requires whole-unit stop"); the
  cancellation path (`cancelInvocations`, `stopsWholeUnitOnAbort`, `handleDirectFailure`) sends
  every abort to a whole-unit reap. Under the leaf, an abort or timeout can use the targeted
  stop first and keep the reap as the fallback.
- Check and build execs would pick up the leaf path: the wrapper's wait for its leaf, the host
  placement, the kill and proof, and the leaf's removal. Placement, kill and removal each launch
  `podman unshare` (`invocation-cgroup.ts`), and the first placement after a unit start also runs
  `podman inspect` (`resolveUnit`, `invocation-boundary.ts`). This cost can offset the gain and must
  be measured in the same A/B (section 3.5). The wrapper itself is not a new cost: its temp
  directory, two fifos, output relay drain and stderr metrics markers are already part of every
  check and build exec, and `execCommand` sets `metricsMarker` for every kind, so parsing them does
  not change.
- The reported CPU time would come from the leaf's own counter instead of the wrapper's reading
  (`metered`, `executions.ts`).
- With the opt-in `execSignals`, a gated exec uses `SIGNALLABLE_EXEC_WRAPPER` and its kind accepts
  the signal verb (`signalsKind`, `backend.ts`). Phase 1 must decide whether check and build get
  that too.

### 3.2 What the restart does today besides killing processes

The reap is a stop followed by a start of the same container. The unit is created once with
`--network=none`, `--read-only`, `--read-only-tmpfs=false`, `--init`, `--userns=auto`, two bounded
tmpfs volumes for `/tmp` and `/home/sandbox`, and the workspace bind. Each effect and how the
deferred design preserves it:

| Effect of stop and start                                                                                                                                                                           | Preserved by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All processes die (including detached ones and the init)                                                                                                                                           | Leaf kill and proof before the response (3.1). Init and the entrypoint are not workload.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `/tmp` and `/home/sandbox` tmpfs volumes unmounted and mounted empty ("podman restart would keep them mounted", `reap` comment)                                                                    | Deferred stop and start before the next exec. No in-place cleanup is added; it could not reset inode counts, mount options or ownership as the mount does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Scratch proof: tmpfs mount type, options, size and inode split, owner (`checkScratchMounts`, `scratch-check.ts`), guarding against a volume bound to a host directory after an interrupted cleanup | Unchanged. The deferred restart sets `scratchProofs` exactly as `reap` does, and `assertScratchProven` still gates the exec. Without a restart no new mount occurs, so no new proof is needed. The unit's last proof stays valid.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| IPC namespace objects (SysV segments, queues, semaphores, POSIX message queues) and `/dev/shm` are dropped with the container's namespaces                                                         | Not clearable in place without a restart. The deferred restart is the only preservation. Their lifetime is bounded by the dirty window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Mount namespace state: a workload with an unprivileged user namespace can create private mounts and keep a namespace alive by bind-mounting its nsfs file on tmpfs.                                | The only reachable handle is on the tmpfs, which the restart unmounts. The kill proof does not remove such a namespace, so the next exec must not start before the restart. Open question 3 asks for a real-Podman test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Network namespace: `--network=none`, loopback only                                                                                                                                                 | Recreated by start; no external state. The workload's sockets close at process death. The next exec after the deferred restart sees a fresh loopback.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Cgroup counters for the unit (CPU usage, peak memory, OOM and pid events) and memory charged to tmpfs pages                                                                                        | Reset or released by the deferred restart. Until it runs, the idle unit holds its tmpfs pages inside the lease's own memory limit. The usage is bounded as before.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Unit cgroup path and cached identity                                                                                                                                                               | The reap calls `invalidate` on the boundary from `cancelInvocations`, before the stop. The deferred restart must do the same, then go through the same `restartUnit`, which calls `clearInvocationLeaves`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Exec client processes that could still reach the unit                                                                                                                                              | The order of the exec path, not a wait in the restart: `restartUnit` skips `awaitInvocationClients` for check and build (section 1). On a normal exit the reap starts only after the exec's own client has exited, and the response follows the reap. The deferred path keeps this: the leaf kill, the response and the restart all come after the client's exit. After any other end (a timeout, a cancellation, or an output read failure, which `supervise` in `core.ts` races against the exit) the reap can start before the client has exited, so once phase 2 defers the restart in those cases, the deferred restart must run `awaitInvocationClients` for check and build too. |
| Workspace content                                                                                                                                                                                  | Retained today and retained here. Stability after the response is the key property the kill proof provides: no process can write `/workspace` after the response.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Rule: the next exec on a lease is admitted only when the unit is clean (restart done, scratch
proof passed) or when this lease never ran a workload in the unit since its last proven restart.
A dirty flag per lease encodes this. It is set on a proven leaf kill and cleared when the
deferred restart and its scratch proof complete. Admission is the only place that clears it
(plus release, which removes the unit).

Who can observe the unit between the response and the next admission? Only operations that
touch `/workspace` or the unit's lifecycle: workspace inspect and apply, output export, and
release. No code outside an exec reads `/tmp` or `/home/sandbox`. This must be confirmed by a
search of every `podman exec`, `cp` and `unshare` call site before Phase 1 (open question 4).

### 3.3 Interactions

- Workspace sync apply (issue #73, closed by #252). `apply` pauses the unit only when it has to:
  `pausedBatch` in `workspace-applier.ts` skips `podman pause` and `podman unpause` when
  `workloadProvenStopped()` is true, or when the lease has no container yet. The first is
  `workspaceWorkloadProvenStopped` (`backend.ts`). It holds only for check and build, when the
  teardown queue is idle, the lease is not suspended, and every invocation is `exited` and
  `cleaned`. For these kinds `cleaned` is recorded by `clearInvocationLeaves`, which in a reap runs
  after the unit's stop has succeeded. So the skip depends on the reap, and an exec that has exited
  but was not reaped still gets the pause (`workspace-applier-pause.test.ts`, "a collected
  whole-unit exec keeps the pause until its reap is proven").

  A deferred reap moves that step to the next admission. Phase 1 must therefore decide what records
  `cleaned` at the response. The proposal is to set it on a proven leaf kill, as `stopInvocation`
  does for the other kinds after a proven targeted stop. The kill proof carries the property the
  skip needs: no workload process is left, and nothing can write the workspace until the next
  admission. If phase 1 leaves this out, the next sync apply pauses and unpauses again. Those two
  Podman calls fall on a lease that runs several execs, where section 3.5 already expects little
  gain; a lease that is released after its exec has no next sync. If the kill proof fell back to the
  inline reap, the skip works as today.

  `isolatedInspect` does not pause for any kind. Its comment names the reap after every check or
  build exec as a reason, which under the deferral becomes the kill proof. `apply` still pauses a
  check or build unit when the proof is missing, so a restart of a paused unit must be tested (open
  question 5). The deferred restart should unpause first if needed, under the teardown queue.

- Lease release right after an exec. `release` queues removal on the teardown queue, which
  already prevails over a queued stop (`LeaseTeardown.stop` returns the removal). A dirty unit
  goes straight to `rm --force --volumes --time 0` and the sandbox tmpfs volume removal, so the
  restart is never run. This is the "skip when release follows" case, and it needs no client
  hint. The harness lease (one check exec, then release) is this case.
- Dependency prepare. `detachDependencies` and `replaceDependencies` run with the lease
  suspended; they remove the unit and create a new one. The dirty flag belongs to the unit
  generation and must be reset when the unit is created, and an admission against a suspended
  lease keeps failing as today (`assertExecutionOpen`). Fetch units are separate containers and
  are untouched.
- Concurrent admission. `assertExecutionOpen` rejects while `teardown.busy`. A deferred restart
  must therefore run before this check, through a single shared per-lease promise: the first
  admission starts it, later admissions await the same promise, and all then go through the usual
  checks (`gate.assertIdle`, duplicate exec id, invocation limit). Execs on one lease are not run
  concurrently today for whole-unit kinds; this must stay true.
- Crash recovery and inventory at node restart. The dirty flag is in memory. After a node
  restart, every adopted unit that is not proven clean must be treated as dirty and restarted
  before its first exec. Concretely: initialise the flag to dirty on adoption, and only
  `create` marks a unit clean. I did not trace the adoption path to the end; the lease
  inventory code (`live-lease-ids.ts`, orphan reclamation in `backend.ts`) is where it would be
  checked. If any path reuses a unit after restart without recreating it, that path needs the
  dirty default. The leaf directories left behind by a crash are removed by the existing
  `clearInvocationLeaves` and `removeStoppedUnit` after a stop; the deferred restart runs them.

### 3.4 Hosts without the cgroup boundary

Behaviour is unchanged. The deferred path is selected per lease only when all of the following
hold: the operator flag is on, `invocationGateSupported` is true from the probe, and
`ptrace_scope` is readable and at least 1. Otherwise `usesInvocationGate` keeps returning false
for check and build, there is no dirty flag, and the exec ends with today's inline reap. The
probe result is read once per backend start; a host that loses support later is covered by
fallback 1 and 2 in 3.1.

### 3.5 Expected latency gain, measurement, default

Upper bound of the gain: the part of today's reap that is on the response path, which is the stop
and the start. The scratch proof is not part of it, because it already runs after the response
(`ContainerLifecycle.reap`, `container.ts`). The code bounds the reap at 2 s for stop, 5 s for start
and 10 s for the scratch check, but those are deadlines, not typical times.

The CI harness (`test/e2e/harness.ts`) reports `execOverheadS` as exec verb time minus child time,
and the harness exec uses a `check` class, so `execOverheadS` includes the stop and the start. In
the phase 0 run tabled below, the one-exec scenario has an `execOverheadS` p50 of 0.172 s, and its
stop and start p50 add up to 0.168 s. The stop and the start are therefore nearly all of the
overhead of an exec, and the gain on that run cannot exceed about 0.17 s. Issue #72 was opened
with a baseline of about 0.13 s for `execOverheadS` p50; the later run is above it. The net gain is
still unknown, because the cost of the leaf path has not been measured.

What the gain depends on:

- When the next admission follows within a short time, the restart still happens before that
  exec, and the cost moves rather than disappears. The saving is only the part that overlaps
  with the client's time between execs, which is zero for a tight loop of execs.
- When release follows, the restart is removed entirely. Release still pays unit removal.
- The leaf path (3.1) adds its own cost to every check and build exec. If that is close to the
  cost of the stop and the start, the net gain on the final exec of a lease is near zero. On the
  repeat-exec path, where the restart still happens, the net may be near zero or negative.

Measurement in Linux CI, using the existing e2e harness:

1. Add an internal timer around `reap` stages (stop, start, scratch proof) and around the leaf
   path (placement, kill-and-prove, removal), reported next to `podmanSpawns`. The harness already
   counts Podman subcommands per verb, so a removed `stop` and `start` shows up directly.
2. Run the existing one-exec-then-release scenario twice in the same job, with the flag off and on,
   same host, same image, same sample count and discard count. Compare `execOverheadS` p50 and p90,
   `verbs.exec` and `verbs.release` p50, and `cellOverheadP50S`. Release may grow slightly, because
   it now removes a dirty unit; report it, and judge the net per lease. `execOverheadS` alone would
   overstate the gain: the wait for the leaf, its placement and the removal of a leaf that is
   already empty come before the child's exit is reported (`launchStream`, `executions.ts`), so they
   count as child time (`secs` in `supervise`, `core.ts`). Of the compared figures, only
   `verbs.exec` and `cellOverheadP50S` include them.
3. Add a second scenario with several sequential execs on one lease, to show where the cost
   moves (exec 2 onwards) and what the repeat-exec path gains or loses.
4. Proposed acceptance threshold, for the owner to confirm: ship the flag in a release only if
   the single-exec scenario improves both `execOverheadS` p50 and `verbs.exec` p50 by a clear margin
   over run-to-run noise and the sequential scenario does not regress p50 or p90.

Phase 0 did the reap stage timer of item 1, the flag-off run of item 2 and the scenario of item 3.
The leaf path timer of item 1 came later and has its own scenario (section 3.6). The flag-on run needs
the phase 1 code.

Phase 0 results (report only, no threshold). Set `CELL_REAP_TIMINGS=1` to record the stages.
Source: the `e2e-reap-timings` artifact, which holds `e2e-overhead.json`, `e2e-reap-single.json`
(schema `cell-e2e-reap-single/v2`) and `e2e-reap-sequential.json` (schema
`cell-e2e-reap-sequential/v2`). All three are also printed in the job summary. Each reap line
records how its scratch proof ended (`ok`, `failed` or `superseded`), and the reap reports count
the outcomes. A release supersedes a proof still in flight, so the scratch percentiles cover only
the proofs that reached a verdict.

The table is one successful Linux `check` run on `main`, job `check (ubuntu-24.04)`:
[run 51719702232](https://github.com/frozename/cell/actions/runs/51719702232). The workflow keeps
the artifact for 30 days.

| Scenario                                 | execOverheadS p50 | execOverheadS p90 | verbs.exec p50 | verbs.release p50 | cellOverheadP50S | reap stop p50/p90 (ms) | reap start p50/p90 (ms) | reap scratch p50/p90 (ms)  |
| ---------------------------------------- | ----------------- | ----------------- | -------------- | ----------------- | ---------------- | ---------------------- | ----------------------- | -------------------------- |
| One exec, then release                   | 0.172 s           | 0.262 s           | 0.374 s        | 0.126 s           | 0.83 s           | 92.7 / 108.2           | 74.9 / 96.9             | none (10 of 10 superseded) |
| Several execs on one lease, first exec   | 0.162 s           | 0.169 s           | 0.273 s        | 0.119 s           | n/a              | 88.6 / 92.1            | 71.0 / 77.4             | 127.5 / 139.8              |
| Several execs on one lease, repeat execs | 0.161 s           | 0.169 s           | 0.262 s        | 0.119 s           | n/a              | 88.6 / 92.1            | 71.0 / 77.4             | 127.5 / 139.8              |

The reap columns and `verbs.release` of the two sequential rows are one figure for both rows: the
report pools every reap of the scenario, since each exec ends with one, and it reports release
once per lease. `cellOverheadP50S` is defined for the single-exec scenario only.

Sample counts in that run: 10 execs and 10 reaps in the single-exec scenario; 2 first execs, 10
repeat execs and 12 reaps in the sequential scenario. In the single-exec scenario the release
superseded all 10 scratch proofs, so that report has no scratch percentile. In the sequential
scenario 10 proofs ended `ok` and 2 were superseded, none failed.

Phase 0 outcome, as the owner recorded it on issue #72 on 2026-12-22. Its figures do not come from
the table above. They come from the measurements in that comment, which are earlier: one Linux CI
run (its figures are those of
[run 51186606173](https://github.com/frozename/cell/actions/runs/51186606173), the pull request run
of #253) and five runs on a host outside CI (Ubuntu 24.04, rootless Podman).

- The comment puts the reap at about 0.15 to 0.22 s. Stop and start are on the response path; the
  scratch proof already runs after the response.
- It puts the phase 1 saving at about 0.11 to 0.14 s, roughly 10% of a warm cycle, on the final
  exec of a lease, minus the cost of what it calls the kill-and-prove wrapper, and little on a
  lease that runs several execs. That cost is the leaf path of 3.1. The exec wrapper itself ran in
  every exec measured here, so it is not a further cost to subtract.
- Its decision: phase 1 is not started. Issue #72 stays open with these numbers, in case later
  measurements change the balance.

The run in the table is later and higher than both ranges. Each figure below is a sum of stage p50
values, in seconds; for the host, the ends of the ranges in the comment are added.

| Sum of stage p50                      | Comment, Linux CI | Comment, host outside CI | Table above |
| ------------------------------------- | ----------------- | ------------------------ | ----------- |
| Stop + start, one exec                | 0.142             | 0.092 to 0.119           | 0.168       |
| Stop + start, several execs           | 0.140             | 0.112 to 0.120           | 0.160       |
| Stop + start + scratch, one exec      | 0.216             | 0.121 to 0.174           | none        |
| Stop + start + scratch, several execs | 0.217             | 0.139 to 0.152           | 0.287       |

The upper ends of the ranges in the comment match its CI run; the lower ends are values that only
its host runs reach. The table run is one sample from runners that vary. Over the 37 successful
`main` runs that published the artifact, from #253 up to
[run 51750528942](https://github.com/frozename/cell/actions/runs/51750528942) on 2026-12-25, stop
plus start in the one-exec scenario goes from 0.100 to 0.255 s with a median of 0.154 s. The table
run is one of them, and six are higher. The difference between the CI run in the comment and the
table run is inside that spread, so it does not show that the reap became slower.

Whether the outcome still holds on the later figures:

- Unchanged: the saving applies only to the final exec of a lease, the cost of the leaf path is
  unmeasured, and phase 1 still adds a dirty state, a second admission path and a new race surface,
  which is what the comment weighs the saving against.
- Changed: the possible saving is larger than the comment says. Before the cost of the leaf path it
  is about 0.17 s in the table run, 15% of that run's 1.136 s warm cycle p50 (`totalS` in
  `e2e-overhead.json`), and about 0.15 s, 13%, at the median of the 37 runs, against roughly 10% in
  the comment.
- Not settled: no threshold was recorded for starting phase 1, so the later figures neither confirm
  the decision nor reverse it. They weaken the argument that the saving is small. The decision of
  2026-12-22 stands until the owner reviews it against these figures; phase 1 is still the next
  phase in the order of section 6 if it is resumed.

Scratch-proof samples of about 5 s were not reap cost. They were seen in the runs outside CI and in
one `main` CI run from before #260
([run 51319284578](https://github.com/frozename/cell/actions/runs/51319284578), one-exec scratch p90
of 5059 ms). They came from a race between the scratch proof after a reap and the lease release,
tracked in #254 and fixed by #260.

Scenario (b), several execs on one lease. Each lease runs one sync, one dependency prepare and
one exec per round, six rounds, two leases, so it yields two first execs and ten repeat execs
(the sample count of the single-exec scenario). The report keeps the first exec of each lease
apart from the repeats, because only the repeats start on a unit that the previous exec reaped.
`verbs.release` is reported once per lease.

Why each round syncs first. An earlier attempt ran a second exec directly after the first and got
`Workspace unavailable` (the client reports `client_error`). That is the workspace readiness
contract in `docs/contracts/sandbox-v1.md` section 4, not a defect: every exec clears readiness at
spawn (`LeaseRuntime` calls `sync.invalidate` before launching, because even a failed launch can
change the tree), and exec admission requires a ready workspace. Readiness returns only after a
sync plan that inspects the tree and a successful apply of that plan, even when the plan needs
no files. A plan without an apply, an apply with a stale plan id, or a failed apply leaves the
workspace unready and gives the same refusal. The exec id must also be new for each exec, since
the contract never reuses one within a lease. The CLI already follows this order for every
`check` (sync, prepare when there is a lockfile, exec), so the scenario follows it too. The
refusal was reproduced and the fix confirmed against the fake Podman backend before the real
scenario was written; `test/e2e-reap-sequential.test.ts` keeps the driver honest on that order.

Running the real scenarios needs Linux with rootless Podman, cgroup v2 delegated to the user and
a systemd user session. The workflow step `test end-to-end node and client on Linux` sets up the
environment (a private Podman root under `$RUNNER_TEMP`, `TMPDIR`, `HOME`, `XDG_CONFIG_HOME`,
`CONTAINERS_CONF` with `cgroup_manager = "systemd"`, `XDG_RUNTIME_DIR`,
`DBUS_SESSION_BUS_ADDRESS`), builds `localhost/cell-linux-sandbox:ci` from `images/Containerfile`,
and then runs:

```sh
export CELL_REAP_TIMINGS=1
cd test/linux-real
bun test ./node-e2e.test.ts
```

On a Linux host with `RUNNER_TEMP` set, `bun run check:ci` replays the same steps. Without
`CELL_REAP_TIMINGS` the scenarios still run and write their reports, with no reap statistics.

Default: ship off by default, per the standing rule on new behaviour. The flag (working name
`deferredReap`, backend option) is per backend and recorded per lease at creation, so a lease
never changes mode mid-life.

### 3.6 Measuring the leaf path

What is measured. Set `CELL_LEAF_TIMINGS=1` and the Linux backend writes one line to stderr (schema
`cell-leaf-timings/v1`) for each gated invocation whose leaf it removed. Unset, which is the default,
no timer is built and no line is written. Set or not, the backend launches the same Podman commands,
and `check` and `build` stay outside the leaf (`leaf-timings.test.ts`). No part of phase 1 exists.

| Field      | What it spans                                                                                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unitMs`   | Finding the unit's cgroup. The first placement after a unit start runs `podman inspect`; a later one reads the cached answer.                                                                                         |
| `rootMs`   | From there until the exec's root process is found in `/proc`. Most of it is the start of the `podman exec` client, which an exec without a leaf pays too, so it is not a cost of the leaf.                            |
| `placeMs`  | The placement write (`podman unshare`) and its verification.                                                                                                                                                          |
| `heldMs`   | The wait for the leaf: from the start of the root process until the placement is verified. It contains `placeMs` and the end of `rootMs`, so the three are not added up. The process start has a resolution of 10 ms. |
| `killMs`   | The kill (`podman unshare`), the wait for `populated 0` and the two `ptrace_scope` reads. Absent when the leaf was already empty.                                                                                     |
| `removeMs` | The leaf's `rmdir` (`podman unshare`), with the check that it is empty when nothing had to be killed.                                                                                                                 |
| `outcome`  | `reclaimed` when the exec's own exit left the leaf empty, `killed` when a stop killed it first. A leaf that goes any other way (a failed placement or stop, a unit restart or removal) writes no line.                |

Where it is measured. `check` and `build` do not use the leaf, so the scenario runs the command of the
one-exec scenario, `/bin/true`, as a `terminal` exec, which does. Each round has three leases, one exec
each, on units with the limits and the image of that scenario:

- `wholeUnit`: a `check` exec as it runs today, ended by the stop and the start.
- `leaf`: the same command as a `terminal` exec.
- `leafSurvivor`: a `terminal` exec that leaves a process behind, so the stop has something to kill.

After a normal exit the executor does not stop a `terminal` exec, but phase 1 would, so the scenario
calls the existing targeted stop itself. It runs 12 rounds, discards two, and reverses the order of the
modes in every other round. It waits 0.5 s after each unit's start, so that the unit's first scratch
check is not part of any mode.

How to read it. The report is `e2e-leaf-path.json` (schema `cell-e2e-leaf-path/v1`) in the
`e2e-reap-timings` artifact, and is printed in the job summary. It is report only: no duration has a
bound.

- `leafLessWholeUnit.leaf.responseS` answers the open question. `responseS` runs from the launch until
  nothing of the exec can run any more, and each value is the difference between the two modes of one
  round. A negative p50 is what phase 1 could save on the final exec of a lease whose processes have
  all exited; zero or more means that the leaf path costs as much as the stop and the start.
- `leafLessWholeUnit.leafSurvivor.responseS` is the same for an exec that leaves a process behind. The
  whole-unit side of it ran `/bin/true`; the stop's cost does not depend on what it kills, but that is
  an assumption here, not a measurement.
- `leafLessWholeUnit.leaf.childS` is the part of the leaf's cost that falls before the reported exit:
  the hold, and the removal of an empty leaf. It should be near `heldMs` plus `removeMs`. A large
  gap means that something else separates the two kinds, and the comparison should not be used.
- `modes.leaf.leaf.outcomes` says how many leaves were empty in time. A `killed` there is an exec whose
  last process was still leaving the leaf when it was checked, and it pays `killMs` as well.
- For the repeat-exec path, take the leaf's own cost (`childS` difference plus the leaf mode's `stopS`)
  as an addition: there the restart is moved, not saved.

How well it transfers to `check` and `build`:

- Same: the exec wrapper and its gate, the placement, kill and removal code, the image, the limits, the
  command and the host. The leaf path does not look at the kind.
- Same by construction: every exec measured is the first placement of its unit, so it pays the
  `podman inspect`. So would every exec under phase 1, because each one starts on a new or a restarted
  unit.
- Not covered: the scenario drives the backend through the executor, without the node, a synced
  workspace or a dependency view, so `verbs.exec` and `cellOverheadP50S` are not in it. The leaf path
  touches none of these, but its figures are not to be added to those of section 3.5 from another run;
  compare modes within one report.
- Not covered: a workload with many processes at its exit, which can take longer to reach
  `populated 0` than one `sleep`, a loaded host, and the dirty flag and admission of phase 1. The
  result is therefore a lower bound of the cost of phase 1, and an upper bound of its gain.

Results: none yet. The table is filled in from the first `main` runs that publish the report.

| Figure                                         | p50 | p90 |
| ---------------------------------------------- | --- | --- |
| `wholeUnit` `responseS` (s)                    |     |     |
| `leaf` `responseS` (s)                         |     |     |
| `leafSurvivor` `responseS` (s)                 |     |     |
| `leafLessWholeUnit.leaf.responseS` (s)         |     |     |
| `leafLessWholeUnit.leafSurvivor.responseS` (s) |     |     |
| `leafLessWholeUnit.leaf.childS` (s)            |     |     |
| `leaf` `heldMs`, wait for the leaf (ms)        |     |     |
| `leaf` `placeMs`, placement (ms)               |     |     |
| `leafSurvivor` `killMs`, kill and proof (ms)   |     |     |
| `leaf` `removeMs`, removal (ms)                |     |     |

## 4. What the safe version saves

The stop and the start are about 0.168 s of the 0.172 s exec overhead in the phase 0 run tabled in
3.5. The safe version removes them from the final exec of a lease, minus the cost of the leaf path
(the wait for the leaf, placement, kill and proof, and removal), and saves little for a lease that
runs many execs. If the leaf path adds overhead comparable to what it saves, the net on the common
path is small, and the complexity (a dirty state, a second admission path, a changed cancel path for
check and build) is hard to justify. Phase 0 did not measure the leaf path, because check and build
do not use it today; section 3.6 measures it on terminal execs. The exec wrapper they already run in is part of the measured `verbs.exec`.
The design should not proceed past Phase 1 without the flag-off and flag-on comparison in 3.5
showing a real gain.

## 5. Test plan

Fake Podman (unit and integration tests, no real kernel):

- Flag off: reap, restart and scratch proof behave as today (existing tests unchanged).
- Flag on, boundary supported: exec ends with kill and proof, no `stop` or `start` is issued,
  dirty flag set, response returned.
- Next exec on a dirty lease: one restart and scratch check run before the exec starts; two
  concurrent admissions share one restart; admission waits for the scratch proof; a failed
  restart or proof retires the lease and the exec is rejected.
- Release after an exec: no `stop` or `start` is issued, removal runs, tmpfs volume removal runs.
- Fallbacks: placement not verified, `ptrace_scope` unreadable or 0, `killAndProve` `unproven`,
  deadline expiry, and leaf removal failure each produce today's inline reap and the old
  failure semantics.
- Cancel, timeout, disconnect and output read failure during check and build with the leaf; abort
  during placement.
- Workspace apply and inspect against a dirty unit, including a paused unit being restarted. An
  apply after a proven leaf kill issues no `pause` or `unpause`; one without the proof issues both.
- Dependency prepare against a dirty unit; adoption after node restart starts dirty.
- Teardown queue ordering of deferred restart, release and `stopInvocation`.

Real rootless Podman (`test/linux-real`, Linux CI):

- A check exec that leaves a detached process, a double-forked process, a process in a new
  session, and a process that forks in a loop while being killed: after the response, the leaf
  is gone and no process other than init and the entrypoint exists in the unit.
- Write to `/workspace` from a leftover process after the response: none must land.
- State left in `/tmp`, `/home/sandbox`, `/dev/shm`, a SysV segment, a POSIX queue, and a
  bind-mounted namespace handle: the next exec must see none of them, matching the baseline run
  with the flag off. Compare output of an identical probe exec in both modes.
- Scratch proof output after a deferred restart equals that after an inline reap.
- Unit on a host with Yama `ptrace_scope` 0, or without cgroup v2 delegation: behaviour matches
  flag off.
- Node restart with a dirty unit: the first exec after restart sees a restarted unit.
- The latency A/B in 3.5, with its JSON summary kept in the workflow output as the harness
  already does.

## 6. Phased rollout

0. Measure. Add the stage timers and the A/B scenarios from 3.5 and the leaf path scenario from 3.6
   with no behaviour change. Decide whether to continue, from the numbers.
1. Release-follows only. Behind the off-by-default flag: kill and prove with the leaf, set dirty,
   restart at next admission, skip on release. Record the proven leaf kill as `cleaned`, so sync
   apply keeps skipping its pause (3.3). Fallbacks as in 3.1. Fake and real tests as above.
2. Cancel, timeout and every other end except the exec client's own exit through the leaf for check
   and build (targeted stop first, whole-unit reap as fallback). The deferred restart then waits for
   exec clients (3.2). Until this phase, these ends keep today's inline reap.
3. Optional: start the restart in the background after a short delay if data show a gap between
   execs that is long enough to overlap it. Default delay off. Admission waits only for the
   remainder.
4. Flip the default only after the flag has run in CI and in an owner-chosen staging soak with no
   fallback or retirement regressions, and the owner approves. Until then it stays off.

## 7. Risks and open questions for the owner

Risks:

- Weaker unit hygiene between execs. The unit holds a prior workload's `/tmp`, IPC objects and
  possibly kept namespaces until the next admission. The state is invisible to every code path
  except an exec, but this is a new invariant that must be kept by construction (dirty flag).
- Leaf path overhead and behavioural drift on check and build, which today run in the exec wrapper
  without a leaf.
- A new admission path in the teardown queue, with a race surface against release, pause for
  apply, and dependency prepare.
- Memory held by idle dirty tmpfs (bounded by the lease limit) until release or next admission.
- `cgroup.kill` and `populated` semantics depend on host kernel support; the probe covers the
  presence, not every future kernel behaviour. A leaf `populated 0` proves the workload is dead;
  it does not prove namespaces and IPC objects are gone.

Open questions:

1. Is a latency gain that may be limited to the final exec of a lease worth the extra state? The
   design stops after Phase 0 if the measured gain is small. It is stopped there now; section 3.5
   says which figures that decision used and what the later ones change.
2. Should a lease that has already run a check or build be allowed to switch modes? The
   proposal says no: the mode is fixed at creation.
3. Is leftover state that only a restart removes (IPC objects, nsfs handles, kept private
   mounts) acceptable between execs of the same lease for the dirty window, given the next exec
   is gated on the restart? The proposal says yes, if the real-Podman tests in section 5 show the
   next exec sees an identical environment to today's.
4. Does any host operation other than an exec read `/tmp`, `/home/sandbox`, or process state in
   the unit between execs (for example result export)? A call-site audit is required before
   Phase 1.
5. Does `podman stop` and `start` of a paused unit behave reliably on supported Podman versions,
   or must the deferred restart unpause first?
6. How are units adopted after a node restart? The design assumes "dirty until proven clean"; the
   adoption path needs to be confirmed against it.
7. What acceptance threshold should gate the flag (3.5, item 4)?
