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
HELPER_TIMING_JSON {"kind":"workspace","action":"pending","identityCheckMs":0.03,"processStartMs":0.2,"firstByteMs":null,"postExitFirstByteMs":null,"exitMs":36}
```

| Field                 | From             | To                                                                                 |
| --------------------- | ---------------- | ---------------------------------------------------------------------------------- |
| `identityCheckMs`     | `argv()` entry   | `argv()` return: the pinned identity checks and argv assembly                      |
| `processStartMs`      | `Bun.spawn` call | `Bun.spawn` returns                                                                |
| `firstByteMs`         | `Bun.spawn` call | first byte on the helper's stdout; null if none before the exit                    |
| `postExitFirstByteMs` | `Bun.spawn` call | first byte read only after the exit (a child still holding stdout); null otherwise |
| `exitMs`              | `Bun.spawn` call | helper process exit (`podman unshare` and the helper inside it)                    |

A launch is tied to its spawn by the argv the launcher built: the spawn site passes the full command, and the
instrumentation matches it against the launcher's argv as a suffix (the backend's `podman --root ...` prefix
comes before it). The caller gets the same process back with its stdout wrapped in a stream that is read only
when the caller reads (high-water mark 0) and passes every chunk through, so the bytes, the backpressure and the
caller's output cap are unchanged. There is no second reader draining the pipe; the first byte is the first
non-empty chunk the caller's own read receives. A byte the caller reads before the exit is `firstByteMs`; one
read only after the exit is `postExitFirstByteMs` (reported once, within 50 ms of the exit, or at the end of
stdout), and never counts as start-up. A byte written before the exit but read just after it lands in the
post-exit field, so a row with a post-exit count is not a clean first-byte row.

In CI the `test rootless Podman backend on Linux` step, and only that step, sets `CELL_HELPER_TIMINGS=1` and
copies the suite's stderr to the raw log `$RUNNER_TEMP/helper-timings-raw/stderr.log` with `tee`. The capture is
best-effort: if the log cannot be created or written, stderr still reaches the job log and the suite's result is
unaffected. The step's exit status is the suite's own (read from `PIPESTATUS`, not from `tee`), so a failing
test still fails the step and the job and a passing one passes. Two steps that cannot fail the job follow it:

- `report helper spawn timings on Linux` (`continue-on-error`, `timeout-minutes: 5`) runs
  `scripts/helper-timing-report.ts`, which groups the lines per helper kind and action and writes
  `helper-timings.md` and `helper-timings.json` in `$RUNNER_TEMP/helper-timings`, with count, p50 and p90 (nearest rank) for the
  four phases and a count of post-exit first bytes, and appends the Markdown to the job summary. It accepts only
  lines whose action is a short kebab-case name.
- `upload helper spawn timings` (`continue-on-error`, `timeout-minutes: 5`) uploads exactly those two generated files as the
  `helper-timings` artifact; the raw stderr log can hold workspace paths and diagnostics, lives in a different
  directory and is never uploaded, so an artifact-service error cannot fail the job either.

The job's `timeout-minutes: 30` is unchanged: the suite runs the same tests, and the extra steps are bounded by
their own five minutes.

What this measures and does not:

- The sample is whatever the suite happens to launch. Actions the suite never launches have no row, and a
  row's `count` says how thin it is. The table is a sample of real use, not a fixed number of launches per
  action, and the suite runs the helpers while other tests are running, so absolute values are noisy; compare
  rows from the same run and judge across several runs.
- The first byte means different things per action and only some of them are protocol markers. `apply` and
  `publish` (workspace) write the staging-ready byte after the upload is staged; `inspect`, `revalidate`,
  `measure-tree`, and dependency `inputs` and `publish` write their result after a walk; the rest write
  nothing (`firstByteMs` null, shown as `-`, with its own count in the JSON). No first byte is a pure
  start-up signal.
- `exitMs` includes the action's own work. Only the no-work actions give the start-up floor.

## CI numbers (Linux, real rootless `podman unshare`)

Not yet recorded. After the first CI run on this change, paste the table from the `Helper spawn cost` heading in
the job summary (or the `helper-timings` artifact) here, with the run it came from, and label it CI. Milliseconds,
p50 / p90.

| kind | action | count | identity p50 | identity p90 | start p50 | start p90 | first byte p50 | first byte p90 | exit p50 | exit p90 |
| ---- | ------ | ----: | -----------: | -----------: | --------: | --------: | -------------: | -------------: | -------: | -------: |
|      |        |       |              |              |           |           |                |                |          |          |

## Criteria for a persistent helper or batching

Decide from the CI table, across at least three CI runs. Separate start-up cost from per-action work: the
start-up cost is what every launch pays whatever it does, so read it only from the actions that do almost
nothing after the helper starts, the no-work actions `workspace pending` and `clear` (each checks or removes one
marker). `workspace sweep` is not one of them: it can walk and remove many entries, so its `exitMs` is work, not
start-up, and it is excluded from the baseline. Everything else includes real work in its `exitMs` and `firstByteMs`.

1. **Start-up is slow**: for the no-work actions, `exitMs` p50 minus `processStartMs` p50 is at least 50 ms.
   That gap is the runtime and Podman `unshare` start-up, since the helper then does almost nothing. Do not
   read start-up from a first byte: `measure-tree`, `inspect`, `inputs` and the like write it only after the
   mount check and the tree walk.
2. **Launch dominates a lease**: the no-work `exitMs` p50 is at least 25 ms and, multiplied by the launches a
   lease issues on its hot path, adds up to at least 10% of the end-to-end lease overhead in the
   `End-to-end overhead` job summary.
3. **Identity check matters**: read `identityCheckMs` only for entry-mode launches. A host configured with
   `helperEntry` re-checks the pinned executable (and script) with a `stat` on every `argv()` call. A
   source-mode launch (no `helperEntry`, `sourceLauncher`) never re-checks identity per call: its
   `identityCheckMs` is only argv assembly, near zero by construction, and says nothing about the cost of the
   check. The table does not label the mode, so confirm which mode the suite's backend used before reading this
   column, and do not take a source-mode near-zero as proof that the check is cheap. `identityCheckMs` p90 is at least 1 ms, or at least 5% of `processStartMs` p50,
   for any row. If so, cache the check only under a stated condition (for example, unchanged `dev`, `ino`, `size`
   and `mtime`) and fall back to the full check otherwise.
4. **A per-action cost, not start-up**: an action whose `exitMs` p50 exceeds the no-work floor by a wide margin
   is doing work (an upload, a tree walk, a dependency walk). That is a cost of the action. Judge it against
   that work, for example the size of the tree it walks, and do not count it toward a persistent helper.

If none of 1 to 3 holds, record the numbers here and close the question. If one holds, batching adjacent actions
into one launch is preferred over a persistent helper, because a launch per action keeps process cleanup,
workspace isolation and the durability and quota checks exactly as they are today. A persistent helper needs its
own ADR covering how a stuck or abandoned helper is killed, how it is bound to one lease, and how the pinned
identity is re-proven, and no design may skip the pinned identity check without checking the condition that
makes skipping safe.
