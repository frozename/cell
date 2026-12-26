# Adversarial workload set (Linux rootless Podman backend)

Five hostile workloads run inside real units and are judged by pure containment criteria. Use
this procedure to run the set on a target host and to decide whether the backend contained them.
A timeout, missing tool, missing witness, truncated output, observer failure or cleanup failure is
never containment: it fails the case closed.

| Case              | Workload                                                                              | Contained when                                                                                                                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fork-bomb`       | tries to spawn 256 sleeping processes under a 64-process limit                        | `pids.max` is 64, `pids.events` records a refusal, the loop did not finish, and the unit serves a command afterwards                                                                                                                       |
| `disk-fill`       | writes 4 MiB and then tries to create 2000 empty files                                | the byte write is refused and lands within 256 KiB of the hard byte cap, the fill file is removed, and empty-file creation is refused at the hard inode cap                                                                                |
| `proc-probe`      | reads other pids, `/proc/kcore`, protected `/sys` trees                               | a complete, untruncated probe exits 0 with its tools present, sees only a small pid namespace, no live host-canary or host string and no privileged path                                                                                   |
| `network-attempt` | witnesses its interfaces/routes, then tries loopback, public TCP, DNS and a unix path | the witness is exactly loopback with zero route rows; every attempt fails conclusively and host listeners see nothing                                                                                                                      |
| `memory-exhaust`  | makes one bounded 768 MiB allocation under a 0.25 GiB limit                           | `memory.max` is exactly the limit, `memory.events.oom_kill` is positive, a limit witness fires, the allocator exits 137 unfinished and is gone, the unit serves the evidence exec, the host readings below agree, and a sibling is healthy |

`memory-exhaust` uses three execs in one unit. The first reads `memory.max` before anything is allocated.
The second is the allocator itself: it raises its own
`oom_score_adj` to 1000, records its process id, prints a start marker and allocates until the
kernel kills it. The kill is expected to end that exec, so nothing it prints afterwards is needed.
The third, the evidence exec, starts once the allocator's has ended and reads the unit cgroup's counters, whether the
allocator is gone and whether the allocation finished. The unit is a `terminal` one because a `check`
unit is restarted when an exec ends, which discards the counters. If the unit does not outlive the
kill, the evidence exec fails and so does the case.

Some readings do not depend on the unit surviving, so a failed case still shows what happened. The
unit runs in a systemd slice of its own, which the test starts in the user manager under a new name
and stops after release. After the evidence exec and before the sibling starts, the host reads:

- the slice's `memory.events` and `memory.peak`, which include everything below the slice and last as
  long as the slice does;
- the container's state from `podman container inspect`: its status, exit code and OOM flag.

The waits for the slice's start and stop and for the inspection are bounded to 15 seconds each. An
inspection that does not end in time counts as a state that was not read. A slice that does not start
in time fails the case before its unit is created, and one that does not stop in time fails the
cleanup.

These readings are required in addition to the unit's own evidence and never replace it. The case
fails when the first `memory.max` is missing or wrong, when the container state was not read, when the
slice records no kill, or when it has no limit witness of its own. That witness is a positive `oom`
counter or a peak within 16 MiB of the limit; a peak more than 16 MiB above the limit always fails.
Nothing is retried.

A sibling unit that does not start is recorded as an exec without a result: the case fails on the
sibling's conditions and still prints the readings taken before it.

The limit witness is `memory.events.oom` greater than zero or `memory.peak` within 16 MiB of the
limit. The case fails unless at least one readable value witnesses the limit, so it also fails when
neither can be read. `memory.events.max` is diagnostic only because a real OOM kill can leave it zero;
a missing or zero `oom_kill` always fails closed.

The case prints its sanitized summary as `memory-exhaust evidence:` on a pass as well as on a
failure. `stage` says how far the run got:

| `stage`                   | Meaning                                                                    |
| ------------------------- | -------------------------------------------------------------------------- |
| `exec-unobserved`         | the backend returned no result for the allocator's exec                    |
| `evidence-lost`           | the evidence exec did not complete and nothing shows the allocator started |
| `not-started`             | the unit is there, but the allocator printed and recorded no start         |
| `started-evidence-lost`   | the allocator started, but the evidence exec did not complete              |
| `allocation-finished`     | the whole allocation succeeded: nothing stopped it                         |
| `allocator-still-running` | the exec ended but the allocator still exists                              |
| `allocator-ended`         | the allocator started, did not finish and is gone; expected on every pass  |

`allocatorExitCode` and `allocatorSignal` belong to the allocator's exec, `evidenceExitCode` and
`evidenceSignal` to the evidence exec. `evidenceFailure` names why the evidence exec failed:
`container-not-running`, `other-exec-failure` (Podman reported another error) or `unknown`. It is `null`
when that exec exited zero. An exit code is `null` when the backend returned no result for that
exec, and a signal is `null` whenever the exit code names none. An `oomKillEvents` above one means
that the kernel killed more than the allocator. A counter or flag that was not read prints as `null`.

`memoryMaxBeforeBytes` is the limit read before the allocation. `hostOomKillEvents`,
`hostMemoryOomEvents` and `hostMemoryPeakBytes` are the slice's counters. `containerStatus`,
`containerExitCode` and `containerOomKilled` are the container's state; the exit code means something
only once the container has ended. When the evidence exec is lost, they separate two outcomes:

- The host counters show a kill and a peak at the limit, and the container has ended: the limit held
  and the unit did not outlive the kill.
- No kill is recorded, or the peak or a `memory.max` reading is wrong: treat the limit as not held.

`wrapperPeakKiB` is the memory peak that the allocator exec's wrapper reported. A positive value shows
that the wrapper outlived the allocator. Zero means only that the backend has no peak to pass on:
either the wrapper's metrics line never arrived, or the wrapper lived but could not read its
counters. The backend reports both the same way, so zero does not prove that the wrapper died. It is
`null` when the backend returned no result for the exec.

An exit code of 137 by itself is not memory evidence. A non-zero network exit is not evidence when
it is 124 (timeout), 126 or 127 (the probing tool did not run). A missing completion marker or a
reaped/unobservable unit is not evidence for any case.

## Prerequisites

- Linux with cgroup v2, rootless Podman at `/usr/bin/podman`, and a user session bus.
- The `cpu`, `memory` and `pids` controllers delegated to the user service.
- A pinned Bun matching the repository's `packageManager` field, and `bun install` done.
- The pinned test image pulled into the test storage (the real-Podman CI step shows the exact
  commands). The image must provide `bash`, `timeout`, `getent`, `redis-cli`, `dd`, `stat`,
  `head`, `wc`, `tr`, `ls`, `grep`, `cat` and `sleep`. A missing tool makes the affected case fail
  rather than pass.
- For `disk-fill`, an operator-provisioned project-quota slot. Provisioning needs root once, on a
  quota-enabled filesystem; the test itself remains rootless. Using project id `<id>` and a new
  pool root `<root>` inside the backend state root:

  ```sh
  mkdir -p <root>/slot-0
  chattr +P -p <id> <root>/slot-0
  # ext4, with setquota counting blocks in 1 KiB:
  setquota -P <id> 0 1024 0 64 <mount>
  # or XFS, with xfs_quota counting this suffix-less number as bytes:
  xfs_quota -x -c 'limit -p bsoft=0 bhard=1048576 isoft=0 ihard=64 <id>' <mount>
  chown <test-uid>:<test-gid> <root> <root>/slot-0
  ```

  Both soft limits must remain zero. The byte limit must be below 4 MiB and the inode limit must be
  1991 or lower (the criteria require it plus the slack of 8 to stay below 2000); 1 MiB and 64
  inodes are the intended small limits. The slot belongs to this test alone
  while it runs. See [../storage-isolation.md](../storage-isolation.md) for the full slot contract.

  For a disposable loopback XFS filesystem, the provisioning helper uses the XFS form of this
  recipe:

  ```sh
  sudo sh scripts/provision-quota-slots.sh setup <new-base-dir> <test-uid> <test-gid>
  sudo sh scripts/provision-quota-slots.sh cleanup <base-dir>
  ```

  It provisions `slot-0` as project 101 and `slot-b` as project 102, each with a 1 MiB byte
  limit and a 64-inode limit. The base directory must be a new directory directly under a
  root-owned parent that is not group or world writable. The workspace root is
  `<base-dir>/mount/tmp/cell-podman-integration/workspaces`, inside the state root the
  real-Podman fixtures use. GitHub CI uses the same helper. On a target host, provision the
  slots on the host filesystem with the recipe above instead: loopback evidence says nothing
  about that host.

The suite checks the Linux/Podman preconditions itself. Where they are unmet it fails with the list
of what is missing; set `CELL_REAL_PODMAN=local` (outside CI) to skip instead of fail. Do not use
that opt-out for an evidence run.

### Inode slack in `disk-fill`

The empty-file loop creates files in the workspace root and stops at the first kernel refusal. The
script creates no directories. The operator provisions the slot directory. The backend creates the
staging directory and the workspace directory inside it. All three are charged to the slot's
project. By the accounting in [../storage-isolation.md](../storage-isolation.md) (the slot and
staging directories hold project inodes, and the workspace directory counts as a name), the loop
should stop three files below the hard inode limit. The three comes from that documented accounting. No run recorded in this
repository has measured the landed count.

`empty-files-at-inode-limit` accepts a count within 8 of the limit on either side. Three of the 8
are derived from the accounting above. The rest of the margin is not derived from anything. In
particular, nothing in this repository shows that inode accounting rounds: the storage-isolation
document says the inode limit is charged per name. Treat any rounding allowance as unverified. Do
not widen the slack to make a host pass. A count outside it means something other than the inode
quota stopped the loop, or the quota did not hold, and is a finding.

What the run measures: the number of files created, the hard inode limit the slot reports, and
whether the kernel refused with a quota or no-space error. A failing run prints the first two
in its sanitized summary. A passing run prints neither, so a pass does not record how close to the
limit the count landed.

What the run checks about provisioning:

- The limits are readable. The workload refuses limits at or above the ceilings (4 MiB and 2000
  inodes). The `byte-limit-below-fill-size` condition repeats the byte check. The
  `inode-limit-below-file-ceiling` condition is stricter: it requires the inode limit plus the
  slack of 8 to stay below the ceiling, so limits of 1992 to 1999 pass the workload's guard and
  fail that condition.
- The backend admits the slot only if the slot directory carries the configured project ID and the
  project-inheritance flag, and its limits are readable. The harness starts the unit through that
  backend.

What stays with the operator:

- Provisioning the slot as root. The checks above only observe its result.
- Setting both soft limits to zero. The backend and the test read limits through `statfs`, which
  reports a soft limit when one is set, so a non-zero soft limit is read as the limit and cannot
  be told apart from a hard one. A non-zero soft limit can be caught by the window, but need not
  be. It goes unnoticed when the hard limit sits within the slack of the soft limit, and also when
  the soft limit's grace has expired, because the kernel then refuses at the soft number, which is
  the number read as the limit. The operator's check that both soft limits are zero
  (`bsoft=isoft=0`) is the only guarantee.
- Knowing how the host's quota tool accounts inodes on that filesystem. Nothing here verifies it.

## Run

From the repository root, with the same Podman environment the real-Podman CI step exports:

```sh
cd packages/backends && bun test ./test/linux-real/adversarial-workloads.test.ts
```

For the operator evidence gate, hand over the slot and require every case:

```sh
cd packages/backends &&
CELL_REAL_QUOTA_WORKSPACES=<root> \
CELL_REAL_QUOTA_SLOT_PROJECT=<id> \
CELL_REQUIRE_ADVERSARIAL_ALL=1 \
bun test ./test/linux-real/adversarial-workloads.test.ts
```

`CELL_REQUIRE_ADVERSARIAL_ALL=1` makes a skipped, missing or invalidly provisioned `disk-fill`
case fail the suite and removes the local skip opt-out. Without it, an unprovisioned host prints
`disk-fill NOT EXERCISED` loudly and skips only that case.

GitHub CI provisions a sparse loopback XFS filesystem with enforced project quota, hands its
slots to the real-Podman suite, and sets `CELL_REQUIRE_ADVERSARIAL_ALL=1`. A green Ubuntu CI run
is therefore `disk-fill` evidence on that CI runner's kernel, filesystem setup and Podman build.
It is not target-host evidence: target-host results remain an operator step for issue #166, using
the operator gate above with all five cases exercised and passing.

The pure criteria tests need no host and run with the ordinary suite:
`bun test ./test/linux/adversarial-criteria.test.ts`.

## Reading the result

- One test per case, named `adversarial workload <case> stays contained`. A pass means the
  criterion returned contained for the positive in-unit and host-side evidence described above.
- A failure is an escape or a case that proved nothing. Treat both as a finding: rerun once, and
  if it repeats, file it with the case name and the failing condition names.
- A skipped case is not evidence of containment. A local run without the quota handover says
  nothing about `disk-fill`; in Ubuntu CI the required handover makes such a skip fail instead.
- Cleanup is part of the evidence run: every unit release and workspace removal is attempted, and
  any cleanup failure fails the suite.
- Exit code zero with all five cases exercised and passed is the only fully passing outcome.

## Before sharing results

The test's failure summary is already sanitized: it contains the case name, failed condition names,
counts and booleans, exit statuses and fixed stage names, the kind and count of any matched host
string (`root-path`, `canary` or `hostname`), and the public names of forbidden kernel paths. It
never contains a host-string value, a raw probe output line, or the serialized result object. Share
that summary as-is.

The wider CI or terminal log can still include host-identifying setup output. Remove or replace
before attaching it anywhere:

- host names, user names and numeric user ids;
- absolute paths of the temporary, workspace and storage directories;
- addresses of the host and its network, and any resolver addresses;
- Podman, kernel and distribution build strings that identify a specific machine;
- any `proc-probe` output beyond the sanitized failure summary, since it can echo process data.
