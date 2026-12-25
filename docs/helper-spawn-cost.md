# Linux helper spawn cost: decision note

Status: decision recorded. Six Linux CI runs on `main` are in [CI numbers](#ci-numbers). Criteria 1 and 2 hold
and criterion 3 does not, so the question is not closed: the follow-up is batching adjacent helper actions into
one launch, as argued in [Decision](#decision). No persistent helper is proposed. This note builds neither, and
`CELL_HELPER_TIMINGS` stays opt-in and unset by default.

## Question

Every Linux helper action (`workspace` and `dependency`) starts a new process through
`podman --root <root> --runroot <runroot> unshare -- <executable> [--no-env-file --config=/dev/null <script>] __cell-helper 1 <kind> <action> ...`
(`packages/backends/src/linux/helper-launcher.ts` builds the part from `unshare`, the backend adds the
`podman` prefix). Each `argv()` call first re-checks the pinned executable and script identity. How much of
an action is spent on that, on starting the process, and on waiting for the helper to finish?

## What is measured

Two sources write timing lines, both through the production launch path: the real `LinuxContainerBackend`,
the real helpers and the real `podman unshare`.

- **The spawn benchmark** (`packages/backends/test/linux-real/helper-spawn-bench.test.ts`) is the decision
  data. It builds a compiled host whose backend names the host's own image as `helperEntry` (`entry-compiled`)
  and calls `/usr/bin/podman` directly, with no wrapper. The host runs 5 warm-up rounds and then 30 measured
  rounds, one launch at a time and nothing else in the host. Each round is `workspace pending` (no marker to
  find), `measure-tree` (an empty tree), then `sweep` and `clear` (an empty stage, no marker). The host writes
  a marker line between warm-up and measurement. The test asserts exactly 30 measured launches per action, all
  `entry-compiled` with exit status 0, and copies only the measured lines to the suite's stderr, labelled
  `"provenance":"benchmark"`. When it fails, its assertion messages show the host's stderr with the timing
  lines left out, so a failed benchmark adds no unlabelled `entry-compiled` lines to the suite's.
- **The suite** (every other test in `packages/backends/test/linux-real`) is context only. Its in-process
  fixtures configure no `helperEntry`, so these launches are `source`. They are whatever the suite happens to
  launch: some go through test Podman wrappers, some are rejected, timed out or killed on purpose, and they run
  between other tests' work. Their lines carry no label, and the report shows them as `suite`. They show which
  actions exist and what each costs next to the others, never the decision.

The compiled lifecycle test (`helper-entry-compiled.test.ts`) runs its host through a logging Podman wrapper
for its command assertions. It does not turn timings on, so the wrapper's start-up and logging never reach the
report. No test runs a bundled host against real Podman, so there are no `entry-script` rows.

## The timing line

`CELL_HELPER_TIMINGS=1` turns on the opt-in instrumentation (`packages/backends/src/linux/helper-timing.ts`).
Unset, the default, nothing is installed: `createHelperLauncher` returns the launcher it always did and the
three spawn sites call `Bun.spawn` directly: each checks `helperTimingsActive()` first, so a disabled build
allocates no closure and enters no timing code. Set, a helper launch writes one line to stderr after the
process exits, once its record is final: at the exit if a byte came before it, otherwise at the first byte
after it, at the end of stdout, on a cancel or read error, 50 ms after the exit if no read is waiting on
stdout, or at the 5 s cap. A launch whose process never exits writes no line:

```
HELPER_TIMING_JSON {"kind":"workspace","action":"pending","mode":"entry-compiled","identityCheckMs":0.03,"processStartMs":0.2,"firstByteMs":null,"postExitFirstByteMs":null,"exitMs":36,"exitCode":0}
```

| Field                 | From             | To                                                                                 |
| --------------------- | ---------------- | ---------------------------------------------------------------------------------- |
| `identityCheckMs`     | `argv()` entry   | `argv()` return: the pinned identity checks and argv assembly                      |
| `processStartMs`      | `Bun.spawn` call | `Bun.spawn` returns                                                                |
| `firstByteMs`         | `Bun.spawn` call | first byte on the helper's stdout; null if none before the exit                    |
| `postExitFirstByteMs` | `Bun.spawn` call | first byte read only after the exit (a child still holding stdout); null otherwise |
| `exitMs`              | `Bun.spawn` call | helper process exit (`podman unshare` and the helper inside it)                    |

`exitCode` is what the process's `exited` resolved with: the exit status, or 128 plus the signal number for a
helper killed by a signal. It labels the outcome without judging it, since success is per action. The backend
never writes `provenance`; the benchmark test adds it to the lines it copies.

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
are unchanged. There is no second reader draining the pipe; the first byte is the first non-empty chunk the
caller's own read receives. A byte the caller reads before the exit is `firstByteMs`; one read only after the
exit is `postExitFirstByteMs` and never counts as start-up. A caller with no read waiting on stdout 50 ms
after the exit gets the line then, with no post-exit byte; a read already waiting is waited for, up to 5 s
after the exit, so a byte from a child that still holds stdout is reported unless it lands after that cap. A
known blind spot: a read abandoned with `releaseLock()`, or a `tee()` branch nobody reads, still counts as
waiting, so its line comes at the cap; no spawn site does either. A byte written before the exit but read just
after it lands in the post-exit field, so a row with a post-exit count is not a clean first-byte row.

## CI wiring

In CI the `test rootless Podman backend on Linux` step, and only that step, sets `CELL_HELPER_TIMINGS=1` and
copies the suite's stderr to the raw log `$RUNNER_TEMP/helper-timings-raw/stderr.log` with `tee`. The capture is
best-effort: if the log cannot be created or written, stderr still reaches the job log and the suite's result is
unaffected. The step's exit status is the suite's own: errexit is off for the capture pipeline only, the suite's
status is read from `PIPESTATUS` right after it and the step exits with it, so neither a failing suite nor a
failing capture (the pipeline's status under `pipefail`) can end the step with another status. A failing test
still fails the step and the job, and a passing one passes. Two steps that cannot fail the job follow it:

- `report helper spawn timings on Linux` (`continue-on-error`, `timeout-minutes: 5`) runs
  `scripts/helper-timing-report.ts`, which writes `helper-timings.md` and `helper-timings.json` in
  `$RUNNER_TEMP/helper-timings` and appends the Markdown to the job summary. It accepts only lines whose action
  is a short kebab-case name, whose mode is one of the three above, whose exit status is an integer from 0 to
  255 and whose provenance, if any, is `benchmark`.
- `upload helper spawn timings` (`continue-on-error`, `timeout-minutes: 5`) uploads exactly those two generated
  files as the `helper-timings` artifact; the raw stderr log can hold workspace paths and diagnostics, lives in
  a different directory and is never uploaded, so an artifact-service error cannot fail the job either.

The job's `timeout-minutes: 30` is unchanged: the benchmark adds one test of about ten seconds, the host build
included, and the extra steps are bounded by their own five minutes.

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

- A run whose benchmark rows are not all `yes` did not run the benchmark as designed, and its test should have
  failed: read that run's log, not its rows.
- In the benchmark only `measure-tree` writes a result. Its first byte comes after the helper's mount check and
  `find` child on an empty tree: the floor for the first protocol byte of an action that walks, not start-up.
  `pending`, `sweep` and `clear` write nothing (`first byte n` 0). In suite rows, `apply` and `publish`
  (workspace) write the staging-ready byte after the upload is staged, `inspect`, `revalidate`, `measure-tree`
  and dependency `inputs` and `publish` write their result after a walk, and the rest write nothing. Compare
  `first byte n` and `post-exit` with `count` before quoting a first-byte figure.
- `exitMs` includes the action's own work. Only the no-work actions give the start-up floor.

## Criteria for a persistent helper or batching

Decide from the decision rows (`decision` `yes`) of at least three CI runs. They are `entry-compiled`, which is
what a compiled host pays. The start-up floor is `pending` and `clear`: each checks or removes one marker and
does nothing else. `sweep` is near the floor on the benchmark's empty stage, but in real use it walks and removes
stage residue, so it is not part of the floor; `measure-tree` runs two child processes, so it is not either.

1. **Start-up is slow**: for `pending` and `clear`, `exit p50` minus `start p50` is at least 50 ms. That gap is
   the runtime and Podman `unshare` start-up, since the helper then does almost nothing.
2. **Launch dominates a lease**: the `pending` and `clear` `exit p50` is at least 25 ms and, multiplied by the
   launches a lease issues on its hot path, adds up to at least 10% of the end-to-end lease overhead in the
   `End-to-end overhead` job summary.
3. **Identity check matters**: in any decision row, `identity p90` is at least 1 ms, or at least 5% of the
   smaller of the same run's `pending` and `clear` `exit p50`, the cheapest whole launch. The yardstick is a
   launch, not `start p50`: that only times the `Bun.spawn` call returning, a small fraction of a millisecond, so
   5% of it would pass almost any check. A host configured with `helperEntry` re-checks the pinned executable
   (and script) with a `stat` on every `argv()` call; a `source` launch never does, so suite rows say nothing
   about the check. If the criterion holds, cache the check only under a stated condition (for example,
   unchanged `dev`, `ino`, `size` and `mtime`) and fall back to the full check otherwise.
4. **A per-action cost, not start-up**: compare a suite row with the same run's suite `source` rows for
   `pending` and `clear`, not with the benchmark, because a `source` launch also transpiles the helper. An action
   well above that floor is doing work (an upload, a tree walk, a dependency walk). Judge it against that work,
   for example the size of the tree it walks, and do not count it toward a persistent helper.

If none of 1 to 3 holds, record the numbers here and close the question. If one holds, batching adjacent actions
into one launch is preferred over a persistent helper, because a launch per action keeps process cleanup,
workspace isolation and the durability and quota checks exactly as they are today. A persistent helper needs its
own ADR covering how a stuck or abandoned helper is killed, how it is bound to one lease, and how the pinned
identity is re-proven, and no design may skip the pinned identity check without checking the condition that
makes skipping safe.

## Recording the decision

The change that added this note was instrumentation only. The numbers and the decision below were recorded
afterwards by these steps. Repeat them after a change to the launch path, such as the batching follow-up:

1. Take the `Helper spawn cost` table from the job summary (or the `helper-timings` artifact) of at least three
   Linux CI runs on `main` after the change lands.
2. Record each run's decision rows in [CI numbers](#ci-numbers), with a link to the run they came from.
3. State in [Decision](#decision), with those numbers, which of criteria 1 to 3 hold, and either close the
   question or name the follow-up: batching first, a persistent helper only with its ADR.

## CI numbers

Six runs of the `check` workflow on `main`, each after the instrumentation landed and each successful. Each
table is that run's decision rows, copied unchanged from `helper-timings.md` in the run's `helper-timings`
artifact; the `check (ubuntu-24.04)` job summary shows the same table under
`Helper spawn cost (real rootless Podman suite)`. Milliseconds. In every run the report counted 120 benchmark
launches and 0 malformed lines, and all four benchmark rows are `yes`: 30 launches each, `entry-compiled`,
status 0. The runner is `ubuntu-24.04` with Podman 4.9.3.

### Run [51341149583](https://github.com/frozename/cell/actions/runs/51341149583), commit `3a8cbca1`

| provenance | kind      | action       | mode           | status | count | decision | identity p50 | identity p90 | start p50 | start p90 | first byte n | first byte p50 | first byte p90 | post-exit | exit p50 | exit p90 |
| ---------- | --------- | ------------ | -------------- | -----: | ----: | -------- | -----------: | -----------: | --------: | --------: | -----------: | -------------: | -------------: | --------: | -------: | -------: |
| benchmark  | workspace | clear        | entry-compiled |      0 |    30 | yes      |         0.04 |         0.06 |      0.28 |      0.33 |            0 |              - |              - |         0 |    69.60 |    75.65 |
| benchmark  | workspace | measure-tree | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.16 |      0.19 |           30 |          68.93 |          73.80 |         0 |    72.18 |    76.86 |
| benchmark  | workspace | pending      | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.17 |      0.21 |            0 |              - |              - |         0 |    70.56 |    75.80 |
| benchmark  | workspace | sweep        | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.16 |      0.18 |            0 |              - |              - |         0 |    71.01 |    75.67 |

### Run [51440519453](https://github.com/frozename/cell/actions/runs/51440519453), commit `6204462a`

| provenance | kind      | action       | mode           | status | count | decision | identity p50 | identity p90 | start p50 | start p90 | first byte n | first byte p50 | first byte p90 | post-exit | exit p50 | exit p90 |
| ---------- | --------- | ------------ | -------------- | -----: | ----: | -------- | -----------: | -----------: | --------: | --------: | -----------: | -------------: | -------------: | --------: | -------: | -------: |
| benchmark  | workspace | clear        | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.24 |      0.29 |            0 |              - |              - |         0 |    68.93 |    76.08 |
| benchmark  | workspace | measure-tree | entry-compiled |      0 |    30 | yes      |         0.03 |         0.04 |      0.16 |      0.20 |           30 |          67.24 |          75.23 |         0 |    70.43 |    79.04 |
| benchmark  | workspace | pending      | entry-compiled |      0 |    30 | yes      |         0.03 |         0.03 |      0.16 |      0.18 |            0 |              - |              - |         0 |    68.72 |    77.75 |
| benchmark  | workspace | sweep        | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.14 |      0.16 |            0 |              - |              - |         0 |    69.98 |    75.82 |

### Run [51536580255](https://github.com/frozename/cell/actions/runs/51536580255), commit `ae698b4c`

| provenance | kind      | action       | mode           | status | count | decision | identity p50 | identity p90 | start p50 | start p90 | first byte n | first byte p50 | first byte p90 | post-exit | exit p50 | exit p90 |
| ---------- | --------- | ------------ | -------------- | -----: | ----: | -------- | -----------: | -----------: | --------: | --------: | -----------: | -------------: | -------------: | --------: | -------: | -------: |
| benchmark  | workspace | clear        | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.31 |      0.37 |            0 |              - |              - |         0 |    94.96 |   101.48 |
| benchmark  | workspace | measure-tree | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.19 |      0.21 |           30 |          92.64 |          98.39 |         0 |    97.48 |   103.32 |
| benchmark  | workspace | pending      | entry-compiled |      0 |    30 | yes      |         0.02 |         0.03 |      0.19 |      0.23 |            0 |              - |              - |         0 |    93.95 |   101.03 |
| benchmark  | workspace | sweep        | entry-compiled |      0 |    30 | yes      |         0.02 |         0.03 |      0.19 |      0.21 |            0 |              - |              - |         0 |    94.70 |   101.32 |

### Run [51649603191](https://github.com/frozename/cell/actions/runs/51649603191), commit `86f1703a`

| provenance | kind      | action       | mode           | status | count | decision | identity p50 | identity p90 | start p50 | start p90 | first byte n | first byte p50 | first byte p90 | post-exit | exit p50 | exit p90 |
| ---------- | --------- | ------------ | -------------- | -----: | ----: | -------- | -----------: | -----------: | --------: | --------: | -----------: | -------------: | -------------: | --------: | -------: | -------: |
| benchmark  | workspace | clear        | entry-compiled |      0 |    30 | yes      |         0.04 |         0.05 |      0.30 |      0.33 |            0 |              - |              - |         0 |    65.14 |    70.63 |
| benchmark  | workspace | measure-tree | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.15 |      0.18 |           30 |          62.42 |          65.81 |         0 |    66.67 |    69.91 |
| benchmark  | workspace | pending      | entry-compiled |      0 |    30 | yes      |         0.03 |         0.03 |      0.15 |      0.20 |            0 |              - |              - |         0 |    63.70 |    69.70 |
| benchmark  | workspace | sweep        | entry-compiled |      0 |    30 | yes      |         0.03 |         0.03 |      0.14 |      0.18 |            0 |              - |              - |         0 |    64.80 |    68.23 |

### Run [51700834849](https://github.com/frozename/cell/actions/runs/51700834849), commit `5fceb24f`

| provenance | kind      | action       | mode           | status | count | decision | identity p50 | identity p90 | start p50 | start p90 | first byte n | first byte p50 | first byte p90 | post-exit | exit p50 | exit p90 |
| ---------- | --------- | ------------ | -------------- | -----: | ----: | -------- | -----------: | -----------: | --------: | --------: | -----------: | -------------: | -------------: | --------: | -------: | -------: |
| benchmark  | workspace | clear        | entry-compiled |      0 |    30 | yes      |         0.03 |         0.04 |      0.19 |      0.24 |            0 |              - |              - |         0 |    67.65 |    73.30 |
| benchmark  | workspace | measure-tree | entry-compiled |      0 |    30 | yes      |         0.02 |         0.05 |      0.15 |      0.18 |           30 |          66.24 |          74.29 |         0 |    69.04 |    77.08 |
| benchmark  | workspace | pending      | entry-compiled |      0 |    30 | yes      |         0.02 |         0.03 |      0.13 |      0.17 |            0 |              - |              - |         0 |    68.02 |    75.05 |
| benchmark  | workspace | sweep        | entry-compiled |      0 |    30 | yes      |         0.02 |         0.03 |      0.14 |      0.17 |            0 |              - |              - |         0 |    68.40 |    75.95 |

### Run [51719702232](https://github.com/frozename/cell/actions/runs/51719702232), commit `d90283d5`

| provenance | kind      | action       | mode           | status | count | decision | identity p50 | identity p90 | start p50 | start p90 | first byte n | first byte p50 | first byte p90 | post-exit | exit p50 | exit p90 |
| ---------- | --------- | ------------ | -------------- | -----: | ----: | -------- | -----------: | -----------: | --------: | --------: | -----------: | -------------: | -------------: | --------: | -------: | -------: |
| benchmark  | workspace | clear        | entry-compiled |      0 |    30 | yes      |         0.04 |         0.05 |      0.32 |      0.35 |            0 |              - |              - |         0 |    80.45 |    85.97 |
| benchmark  | workspace | measure-tree | entry-compiled |      0 |    30 | yes      |         0.03 |         0.05 |      0.17 |      0.21 |           30 |          75.14 |          80.98 |         0 |    79.51 |    85.70 |
| benchmark  | workspace | pending      | entry-compiled |      0 |    30 | yes      |         0.03 |         0.03 |      0.18 |      0.19 |            0 |              - |              - |         0 |    78.07 |    85.05 |
| benchmark  | workspace | sweep        | entry-compiled |      0 |    30 | yes      |         0.03 |         0.04 |      0.18 |      0.20 |            0 |              - |              - |         0 |    79.85 |    84.90 |

### End-to-end overhead in the same runs

From each run's `End-to-end overhead` report (the job summary, and the same JSON on the `E2E_OVERHEAD_JSON`
line of the job log): `cellOverheadP50S` in seconds, and the `unshare` counts of `podmanSpawns`, which are
medians over the 10 warm lease lifecycles the report keeps. In every run `unshare` appears under `syncApply`
and `prepare` only.

| run                                                                       | `cellOverheadP50S` | `syncApply` `unshare` | `prepare` `unshare` |
| ------------------------------------------------------------------------- | -----------------: | --------------------: | ------------------: |
| [51341149583](https://github.com/frozename/cell/actions/runs/51341149583) |              0.615 |                     2 |                   2 |
| [51440519453](https://github.com/frozename/cell/actions/runs/51440519453) |              0.615 |                     2 |                   2 |
| [51536580255](https://github.com/frozename/cell/actions/runs/51536580255) |               0.83 |                     2 |                   2 |
| [51649603191](https://github.com/frozename/cell/actions/runs/51649603191) |              0.633 |                     2 |                   2 |
| [51700834849](https://github.com/frozename/cell/actions/runs/51700834849) |              0.619 |                     2 |                   2 |
| [51719702232](https://github.com/frozename/cell/actions/runs/51719702232) |               0.83 |                     2 |                   2 |

`podmanSpawns` counts `podman` subcommands, not helper actions. Read from the code paths, not from the report,
the two `syncApply` launches are the workspace `publish` and the `clear` that follows it, and the two `prepare`
launches are the dependency `inputs` and `mountpoints`: four helper launches for one warm lease.

These are leases on a fresh workspace. A warm lease that adopts a retained workspace makes a fifth `unshare`
launch, the adopt helper in `acquire`. The reuse scenario (`C32` in `test/linux-real/node-e2e.test.ts`) reports
it separately and pins the Podman launches of every verb in `reuseWarmPodmanSpawns` (`test/e2e/reuse.ts`). That
launch walks the donor's tree, so it is not a start-up floor, and the decision below does not count it.

## Decision

Figures derived from the tables above, per run. The gap is `exit p50` minus `start p50`, in milliseconds. The
lease share is four launches at that action's `exit p50`, in seconds and as a share of `cellOverheadP50S`. The
identity threshold is 5% of the smaller of the run's `pending` and `clear` `exit p50`, in milliseconds.

| run         | `pending` gap | `clear` gap |  4 × `pending` |    4 × `clear` | largest `identity p90` | identity threshold |
| ----------- | ------------: | ----------: | -------------: | -------------: | ---------------------: | -----------------: |
| 51341149583 |         70.39 |       69.32 | 0.282 s, 45.9% | 0.278 s, 45.3% |                   0.06 |               3.48 |
| 51440519453 |         68.56 |       68.69 | 0.275 s, 44.7% | 0.276 s, 44.8% |                   0.05 |               3.44 |
| 51536580255 |         93.76 |       94.65 | 0.376 s, 45.3% | 0.380 s, 45.8% |                   0.05 |               4.70 |
| 51649603191 |         63.55 |       64.84 | 0.255 s, 40.3% | 0.261 s, 41.2% |                   0.05 |               3.19 |
| 51700834849 |         67.89 |       67.46 | 0.272 s, 44.0% | 0.271 s, 43.7% |                   0.05 |               3.38 |
| 51719702232 |         77.89 |       80.13 | 0.312 s, 37.6% | 0.322 s, 38.8% |                   0.05 |               3.90 |

1. **Start-up is slow: holds.** The gap is 63.55 to 94.65 ms, at least 50 ms for both actions in all six runs.
   `start p50` is 0.13 to 0.32 ms, so almost all of a launch that does no work is runtime and Podman `unshare`
   start-up.
2. **Launch dominates a lease: holds.** The `pending` and `clear` `exit p50` is 63.70 to 94.96 ms, at least 25
   ms in every run. Four launches come to 0.255 to 0.380 s against a `cellOverheadP50S` of 0.615 to 0.83 s:
   37.6% to 45.9% of the overhead, at least 10% in every run. Counting only the two `syncApply` launches still
   gives 18.8% to 22.9%. The product is an estimate of the launch share, not a measurement of it. The end-to-end
   node also starts its helpers differently from the benchmark, in two ways. Neither makes the estimate too
   high, so the criterion holds with both:
   - **Launch mode.** The end-to-end node configures no `helperEntry`, so its launches are `source`, while the
     decision rows are `entry-compiled`. The same runs' suite `source` rows for `clear` (85 to 107 launches a
     run, context only) have an `exit p50` of 72.20 to 107.09 ms, above the benchmark's `clear` in every run, so
     the compiled figure does not overstate what a `source` launch costs.
   - **Logging wrapper.** The end-to-end node makes every Podman call through a `/bin/sh` script that logs the
     call and then execs `/usr/bin/podman` (`podmanPath` in `test/linux-real/node-e2e.test.ts`, written by
     `podmanSpawnLog` in `test/e2e/harness.ts`); `podmanSpawns` is counted from that log. The benchmark calls
     `/usr/bin/podman` directly, and so does the Podman baseline that `cellOverheadP50S` subtracts
     (`measurePodmanBaseline` in `test/e2e/node.ts`). So the wrapper's time is in the overhead, for each of the
     15 Podman calls of a warm lease (the sum of the `podmanSpawns` counts, the same in all six runs), and not
     in the launch cost. That biases the share down: taking the wrapper out of the overhead, or adding it to the
     four launches, can only raise it. No report times the wrapper, so only the direction of the bias is known,
     not its size.
3. **Identity check matters: does not hold.** `identity p90` is 0.03 to 0.06 ms over all 24 decision rows:
   below 1 ms, and below the 5% threshold of 3.19 to 4.70 ms in every run. Caching the identity check is not
   warranted.

Criteria 1 and 2 hold, so the question is not closed. The spawn cost is material: a launch that does no work
costs 64 to 95 ms, and by the estimate above each launch removed from a warm lease is worth about a tenth of its
overhead (9.4% to 11.5%). By the rule in [Criteria for a persistent helper or
batching](#criteria-for-a-persistent-helper-or-batching), the follow-up is batching adjacent helper actions into
one launch, starting with the four launches of a warm lease: the two in `syncApply` and the two in `prepare`.
Two actions are batched only where the checks that run between them today keep their order. The result is
measured with the same benchmark and the same `End-to-end overhead` report, where the `unshare` counts should
fall. The saving that report shows includes one run of the logging wrapper per launch removed, which a host
without the wrapper does not have. The reuse scenario's pinned counts fall with them, so that change updates
`reuseWarmPodmanSpawns` in the same commit. A persistent helper is not proposed; it would need its own ADR
first. This note builds neither.
