# Linux helper spawn cost: decision note

Status: measuring. No persistent helper or batching is built until the CI numbers below meet the criteria.

## Question

Every Linux helper action (`workspace` and `dependency`) starts a new process through
`podman --root <root> --runroot <runroot> unshare -- <executable> [--no-env-file --config=/dev/null <script>] __cell-helper 1 <kind> <action> ...`
(`packages/backends/src/linux/helper-launcher.ts` builds the part from `unshare`, the backend adds the
`podman` prefix). Each `argv()` call first re-checks the pinned executable and script identity. How much of
an action is spent on that, on starting the process, and on waiting for the helper to finish?

## Method

There is no separate benchmark. The numbers come from the launches the real rootless Podman backend suite
(`packages/backends/test/linux-real`) already makes, through the production launch path: the real
`LinuxBackend`, the real helpers, real fixtures and the real `podman unshare`.

`CELL_HELPER_TIMINGS=1` turns on the opt-in instrumentation (`packages/backends/src/linux/helper-timing.ts`).
Unset, the default, nothing is installed: `createHelperLauncher` returns the launcher it always did and the
three spawn sites call `Bun.spawn` directly: each checks `helperTimingsActive()` first, so a disabled build
allocates no closure and enters no timing code. Set, every helper launch writes one line to stderr when the
process exits:

```
HELPER_TIMING_JSON {"kind":"workspace","action":"pending","mode":"entry-compiled","identityCheckMs":0.03,"processStartMs":0.2,"firstByteMs":null,"postExitFirstByteMs":null,"exitMs":36}
```

| Field                 | From             | To                                                                                 |
| --------------------- | ---------------- | ---------------------------------------------------------------------------------- |
| `identityCheckMs`     | `argv()` entry   | `argv()` return: the pinned identity checks and argv assembly                      |
| `processStartMs`      | `Bun.spawn` call | `Bun.spawn` returns                                                                |
| `firstByteMs`         | `Bun.spawn` call | first byte on the helper's stdout; null if none before the exit                    |
| `postExitFirstByteMs` | `Bun.spawn` call | first byte read only after the exit (a child still holding stdout); null otherwise |
| `exitMs`              | `Bun.spawn` call | helper process exit (`podman unshare` and the helper inside it)                    |

`mode` says how the helper was started; `createHelperLauncher` sets it from the backend's `helperEntry`:

| `mode`           | Configured as                                    | Every launch                                                                                                 |
| ---------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `source`         | no `helperEntry`                                 | runs the TypeScript helper source under the running Bun, so it transpiles it; `argv()` re-checks no identity |
| `entry-compiled` | `helperEntry` with an executable (compiled host) | runs the host's compiled image; `argv()` re-checks the pinned executable                                     |
| `entry-script`   | `helperEntry` with a script (bundled host)       | runs the bundled script under the pinned executable; `argv()` re-checks both                                 |

A launch is tied to its spawn by the argv the launcher built: the spawn site passes the full command, and the
instrumentation matches it against the launcher's argv as a suffix (the backend's `podman --root ...` prefix
comes before it). When an identical argv is pending more than once the spawn takes the most recent one, and an
argv built for a launch that never spawned (aborted, or rejected before the spawn) expires after 10 s. The
caller gets the same process back with its stdout wrapped in a stream that is read only when the caller reads
(high-water mark 0) and passes every chunk through, so the bytes, the backpressure and the caller's output cap
are unchanged. There is no second reader draining the pipe; the first byte is the first
non-empty chunk the caller's own read receives. A byte the caller reads before the exit is `firstByteMs`; one
read only after the exit is `postExitFirstByteMs` (reported once, within 50 ms of the exit, or at the end of
stdout), and never counts as start-up. A byte written before the exit but read just after it lands in the
post-exit field, so a row with a post-exit count is not a clean first-byte row.

Where the suite's launches come from: its in-process backend fixtures configure no `helperEntry`, so their
launches are `source`. The `entry-compiled` launches come from the compiled-host test
(`test/linux-real/helper-entry-compiled.test.ts`), which runs a compiled host through a lease and a dependency
fetch: it passes `CELL_HELPER_TIMINGS` on to the host when the suite has it, and copies the host's timing lines
from the host's captured stderr to the suite's stderr. No test runs a bundled host against real Podman, so
there are no `entry-script` rows.

In CI the `test rootless Podman backend on Linux` step, and only that step, sets `CELL_HELPER_TIMINGS=1` and
copies the suite's stderr to the raw log `$RUNNER_TEMP/helper-timings-raw/stderr.log` with `tee`. The capture is
best-effort: if the log cannot be created or written, stderr still reaches the job log and the suite's result is
unaffected. The step's exit status is the suite's own (read from `PIPESTATUS`, not from `tee`), so a failing
test still fails the step and the job and a passing one passes. Two steps that cannot fail the job follow it:

- `report helper spawn timings on Linux` (`continue-on-error`, `timeout-minutes: 5`) runs
  `scripts/helper-timing-report.ts`, which groups the lines per helper kind, action and mode and writes
  `helper-timings.md` and `helper-timings.json` in `$RUNNER_TEMP/helper-timings`, with count, p50 and p90 (nearest
  rank) for the four phases, the number of launches behind the first-byte percentiles (`first byte n`) and the
  number whose only first byte came after the exit (`post-exit`), and appends the Markdown to the job summary.
  It accepts only lines whose action is a short kebab-case name and whose mode is one of the three above.
- `upload helper spawn timings` (`continue-on-error`, `timeout-minutes: 5`) uploads exactly those two generated
  files as the `helper-timings` artifact; the raw stderr log can hold workspace paths and diagnostics, lives in
  a different directory and is never uploaded, so an artifact-service error cannot fail the job either.

The job's `timeout-minutes: 30` is unchanged: the suite runs the same tests, and the extra steps are bounded by
their own five minutes.

What this measures and does not:

- The sample is whatever the suite happens to launch. Actions the suite never launches have no row, and a
  row's `count` says how thin it is. The table is a sample of real use, not a fixed number of launches per
  action, and the suite runs the helpers while other tests are running, so absolute values are noisy; compare
  rows from the same run and judge across several runs.
- The modes differ in what a launch pays. A `source` launch transpiles the helper source every time, which a
  compiled host never does, and its `identityCheckMs` is argv assembly only. The `entry-compiled` rows come
  from one test's lifecycle, so they hold a handful of launches per run; quote the count with every number.
- The first byte means different things per action and only some of them are protocol markers. `apply` and
  `publish` (workspace) write the staging-ready byte after the upload is staged; `inspect`, `revalidate`,
  `measure-tree`, and dependency `inputs` and `publish` write their result after a walk; the rest write
  nothing (`firstByteMs` null, shown as `-`, with `first byte n` 0). No first byte is a pure start-up signal.
  Before quoting a first-byte figure, compare `first byte n` and `post-exit` with `count`: a row with a
  non-zero `post-exit` is not a clean first-byte row, and a figure resting on a few launches is not
  representative.
- `exitMs` includes the action's own work. Only the no-work actions give the start-up floor.

## Reading the report

The report has one row per provenance, helper kind, action, launch mode and exit status, benchmark rows first.
Milliseconds; percentiles are nearest rank.

| Column                             | Meaning                                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `provenance`                       | `benchmark`: a measured repetition the spawn benchmark forwarded. `suite`: any other launch of the suite          |
| `kind`, `action`                   | the helper and the action it ran                                                                                  |
| `mode`                             | how the helper was started (table above)                                                                          |
| `status`                           | the exit status (`exitCode`); a row holds one status. Success is per action: `pending` exits 1 for a marker found |
| `count`                            | launches in the row                                                                                               |
| `decision`                         | `yes` for a `benchmark` row with status 0 and at least 20 launches; only those rows are decision data             |
| `identity p50`, `identity p90`     | `identityCheckMs`                                                                                                 |
| `start p50`, `start p90`           | `processStartMs`                                                                                                  |
| `first byte n`                     | launches with a first byte before the exit: the sample behind the first-byte percentiles                          |
| `first byte p50`, `first byte p90` | `firstByteMs` over those launches; `-` when there are none                                                        |
| `post-exit`                        | launches whose only first byte came after the exit                                                                |
| `exit p50`, `exit p90`             | `exitMs`                                                                                                          |

## Criteria for a persistent helper or batching

Decide from the CI table, across at least three CI runs, one mode at a time. A compiled host pays what the
`entry-compiled` rows show, so judge compiled-helper cost from those rows. A `source` row is what a host run
from source without `helperEntry` pays, never a stand-in for a compiled one: if a run has no `entry-compiled`
row for an action a criterion needs, say so instead of reading the `source` row.

Separate start-up cost from per-action work: the start-up cost is what every launch pays whatever it does, so
read it only from the actions that do almost nothing after the helper starts, the no-work actions
`workspace pending` and `clear` (each checks or removes one marker). `workspace sweep` is not one of them: it
can walk and remove many entries, so its `exitMs` is work, not start-up, and it is excluded from the baseline.
Everything else includes real work in its `exitMs` and `firstByteMs`.

1. **Start-up is slow**: for the no-work actions, `exitMs` p50 minus `processStartMs` p50 is at least 50 ms.
   That gap is the runtime and Podman `unshare` start-up, since the helper then does almost nothing. Do not
   read start-up from a first byte: `measure-tree`, `inspect`, `inputs` and the like write it only after the
   mount check and the tree walk.
2. **Launch dominates a lease**: the no-work `exitMs` p50 is at least 25 ms and, multiplied by the launches a
   lease issues on its hot path, adds up to at least 10% of the end-to-end lease overhead in the
   `End-to-end overhead` job summary.
3. **Identity check matters**: read `identityCheckMs` only from `entry-compiled` and `entry-script` rows. A
   host configured with `helperEntry` re-checks the pinned executable (and script) with a `stat` on every
   `argv()` call. A `source` launch never re-checks identity per call: its `identityCheckMs` is only argv
   assembly, near zero by construction, and says nothing about the cost of the check. The criterion holds when
   `identityCheckMs` p90 is at least 1 ms, or at least 5% of `processStartMs` p50, for any entry-mode row. If
   so, cache the check only under a stated condition (for example, unchanged `dev`, `ino`, `size` and `mtime`)
   and fall back to the full check otherwise.
4. **A per-action cost, not start-up**: an action whose `exitMs` p50 exceeds the no-work floor by a wide margin
   is doing work (an upload, a tree walk, a dependency walk). That is a cost of the action. Judge it against
   that work, for example the size of the tree it walks, and do not count it toward a persistent helper.

If none of 1 to 3 holds, record the numbers here and close the question. If one holds, batching adjacent actions
into one launch is preferred over a persistent helper, because a launch per action keeps process cleanup,
workspace isolation and the durability and quota checks exactly as they are today. A persistent helper needs its
own ADR covering how a stuck or abandoned helper is killed, how it is bound to one lease, and how the pinned
identity is re-proven, and no design may skip the pinned identity check without checking the condition that
makes skipping safe.
