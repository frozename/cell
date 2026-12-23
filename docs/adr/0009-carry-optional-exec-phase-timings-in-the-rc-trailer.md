# 0009. Carry optional exec phase timings in the RC trailer

- Status: proposed
- Date: 2026-12-23
- Note: `docs/adr/` ends at 0008. This decision takes the next free number at merge; if another ADR merges first, renumber this file and its references.

## Context

The only per-exec measurements are `secs`, `cpuS` and `peakRssKiB` in the RC trailer. `cpuS` and `peakRssKiB` are diagnostic values the Linux backend parses from a stderr tail (`packages/backends/src/linux/metrics.ts`), and `secs` covers only the child launch and run. Nothing says where the rest of an exec's wall time goes. When an end-to-end latency run misses its target, nobody can tell whether the time went to request decoding, lease admission, the backend launch, the child, the stop and output drain, or the reply. Issue #88 asks for per-phase timings in the trailer and the structured events, and for a pull-only metrics snapshot, as the attribution tool for the latency work.

Constraints:

- Sandbox v1 is an unpublished draft. `AGENTS.md`, the `@cell/contract` README and the contracts README allow the draft to be revised before publication without a `CONTRACT_VERSION` bump. After publication every change, even an additive one, is a new version (§2).
- Penumbra and llamactl pin v1 and parse the trailer with a strict five-field grammar. A node that changes the trailer bytes by default would turn every exec on an older client into a `transport` failure.
- The exit table and every client exit code must stay byte-for-byte unchanged; `exit-table.json` is pinned by its sha256.
- Like `cpuS` and `peakRssKiB`, timings must never drive a protocol or security decision.

## Decision

### Phases

An exec on a node passes through six consecutive phases, named after the code path and listed in `EXEC_PHASES` (`@cell/contract`):

| Phase     | Where it starts                                                                 |
| --------- | ------------------------------------------------------------------------------- |
| `request` | The node receives the request (`handleDataPlane`).                              |
| `admit`   | The request is valid; lease activity admission and the exec checks follow.      |
| `spawn`   | The executor asks the backend to launch the child (`IsolationUnit.spawn`).      |
| `run`     | The backend returned a running child.                                           |
| `collect` | The child exited, the deadline fired or the exec was cancelled; stop and drain. |
| `finish`  | The executor returned; lease activity release and reply composition follow.     |

Each phase ends where the next starts, and the last ends when the node composes the RC or ERR line. The phases therefore partition the node's wall time for the exec: their unrounded sum equals it. A phase the exec never entered (a refused exec never reaches `spawn`; a failed launch never reaches `run`) is absent. Acquire, workspace sync, dependency preparation and release are separate verbs, measured by the client per verb (prepare already reports its own `secs`), and are not exec phases.

The node owns the timeline and reads one injected monotonic clock (`performance.now` unless an embedder or a test supplies another). The executor only reports boundaries through an optional `ExecPhaseMarks` sink on `ExecOptions`; it never reads anything back, and it drops a mark from a launch that settles after the exec already ended.

### Wire: an optional fifth trailer field

The RC trailer gains an optional field after `peakRssKiB`: a comma-separated `name=seconds` list, in `EXEC_PHASES` order, each name at most once, with the existing `seconds` grammar (millisecond resolution). Example: `@@SANDBOX-RC 0 1.25 0.5 2048 request=0.001,admit=0,spawn=0.05,run=1.2,collect=0.002,finish=0@@`. Rounding each phase to the millisecond keeps the sum of the listed values within 0.5 ms per listed phase of the measured wall time. ERR lines are unchanged and carry no timings.

`parseRcTrailer` accepts both forms and rejects any other sixth field (empty, unordered, repeated, unknown or over-precise lists). The SDK and the conformance exit check follow from it.

### Node: off by default

`NodeServiceDependencies.execTimings` selects the behaviour:

- `off` (default): no timeline, no log line, no snapshot section; the trailer bytes are unchanged.
- `local`: each exec that reaches a lease produces one `exec` line on `onLog` (outcome, wall time and per-phase milliseconds) and is aggregated into `snapshot().exec` (outcome counters and fixed-bucket histograms for the wall time and each phase). The wire is unchanged.
- `trailer`: `local`, plus the phase field on every RC trailer. An operator turns it on only once every client of the node parses the field, that is runs an SDK at or after this change.

The snapshot stays pull-only: it is computed in process, read on demand through `service.snapshot()`, and resets with the process. Nothing is pushed and no exporter runs. `NodeServiceDependencies.monotonicMs` injects the clock; tests use it to make every phase deterministic.

### Versioning

This is a pre-publication revision of the v1 draft, so `CONTRACT_VERSION` stays `v1`, the exit table and its pin are untouched and no client exit code changes. With timings off, a node's bytes are exactly those of the previous draft, so a node at the default and an older client still interoperate. Consumers that move their pinned conformance run to this revision gain two positive and six negative trailer frames in `checkExitTable`.

## Consequences

Latency work can attribute an exec's wall time to request decoding, admission, launch, child run, stop and drain, or reply, from the client (trailer) or from the node (log and snapshot), without a debugger or a second clock. The cost is one optional trailer field every client must now parse, a node option, one log line kind and one snapshot section. The timings must never feed a verdict, a retry, placement or a security decision; the contract says so and clients only check their grammar. Once v1 is published, any further change to the field is a new contract version. Reverting is a revert: nothing ships enabled.

## Alternatives considered

- **A separate `@@SANDBOX-TIMINGS` stderr line.** Rejected: older clients already reject any unknown `@@SANDBOX-` protocol line, so it breaks them exactly as a trailer field does, adds a framing position to the §4.4 ordering rules, and the issue asks for the trailer.
- **Client-requested timings per exec.** Rejected: an `ExecArgs` flag is refused as an unknown field by every older node, so a client would need discovery first. An operator option keeps the wire unchanged until every client can parse it.
- **Per-exec `SandboxEvent`s on `sandbox.events`.** Rejected: the lease event stream is durable, per client and closed, so this would add a database write per exec and a new event type for every client. The node log is the structured event surface operators already read, and the snapshot is derived from the same records.
- **Labelling the field `v1.1` as ADR 0008 does for export.** Rejected: exact contract-string comparison would refuse every v1 peer, so the option could never be enabled gradually, and the pre-publication allowance covers an optional, default-off field.
- **A push exporter or background aggregation.** Rejected by the issue: the snapshot is read on demand only.
- **Timings always on in the log and snapshot.** Rejected: new log lines and snapshot fields are visible behaviour for embedders, and new behaviour ships off.
