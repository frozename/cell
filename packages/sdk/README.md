# @cell/sdk

## Purpose

The client SDK over the sandbox contract. A client uses it to build and parse wire requests, run the client protocol against a node, prepare workspace archives, and turn exit codes and stderr into verdicts. It depends only on `@cell/contract`.

## Stability

Pre-alpha. The package is private and versioned `0.0.0`, and it tracks the draft sandbox v1 contract. It checks the contract version on the first verb and refuses a mismatching node (`ContractMismatchError`). Everything reachable from the entry point below is public; everything else under `src/` is internal.

## Entry points

The only entry point is `@cell/sdk` (`src/index.ts`). It exports runtime values in these groups:

- **Client run.** `runClient`, `runClientOutcome`, `createClientDependencies`, `createExchangeConnect`, `DeferError`.
- **Control client.** `createControlClient`, a pinned HTTPS client for one node's `sandbox.offer` and `sandbox.list` queries and its `sandbox.events` subscription. Every reply is validated against the contract schemas. The event stream caps each SSE frame (`maxEventBytes`, default 64 KiB), drops a silent stream after `idleTimeoutMs`, ends on the caller's abort signal, and after a dropped connection reconnects with `Last-Event-ID` set to the last accepted event, up to `reconnectAttempts` consecutive times. Before the first event the reconnect carries the caller's `lastEventId`; a stream started without one restarts at the node's current tail, so events written while it was down are missed. An established stream that stays silent past `idleTimeoutMs` is reconnected without counting against `reconnectAttempts`, since the node need not send pings. A transport-class tRPC error, as an HTTP envelope or a `serialized-error` frame, is retried like a drop; protocol, authorization and contract (`NOT_FOUND`) failures are never retried.
- **Wire.** `buildAcquire`, `buildDataRequest`, `buildCliAcquire`, `buildCliExec`, `parseOffer`, `parseHello`, `parseAcquire`, `acquire`, `mapCliClass`, `decodeWireJson`. `decodeWireJson` refuses a repeated name and nesting deeper than 64. It keeps the names of node replies and up to 512 others of at most 256 units; past that, one fixed name that every contract schema refuses stands in for the others.
- **Result export (off by default).** `exportVerbsAvailable` says whether a `hello` verb list and a lease's exec claims both carry `export-plan` and `export-read` ([section 10](../../docs/contracts/sandbox-v1.md#10-result-export-draft-off-by-default)). The data transport that `connect` returns has `exportPlan` and `exportRead`. Each one refuses with `client_error` and sends nothing unless the session's last `hello` and the request's claims carry both verbs. `exportRead` also refuses a selection outside the last plan, or one made after an exec since that plan. It returns the reply line, exactly the body it describes, checked by length and SHA-256, and the tar's `members`. The body is read with `readExportTar` from `@cell/contract/untrusted`, and its members must be exactly the selection, in order, each with the size and digest the last plan reported; that reader does not confine paths, so this check is what does. Any mismatch is `transport`. A node refusal keeps its code in `DeferError.refusal`; `quota` (like `reject`, `lease_invalid` and `unavailable`) defers as `client_error`, so a read over the tar cap defers with `refusal: "quota"`. Over SSH the body streams into one buffer of the size the reply line names, and the read stops at the first byte past it; `export-read` has its own deadline, `exportReadTimeoutMs` (default 600 s), apart from `sshExchangeTimeoutMs`. The client does not extract the tar: the embedder writes the checked members out under the section 4 no-follow rules. An embedder that supplies its own `connect` implements both methods. `runClient` calls neither.
- **Exit interpretation.** `interpretExit`, `interpretRunner`, `isNodeTimeout`.
- **Version.** `assertContractMatch`, `ContractMismatchError`.
- **Archives.** `prepareArchive`.
- **Write-back.** `applyWriteBack`, which checks a complete `sync-out` reply and its Git bundle and brings it into the client repository as one new ref, `refs/cell/out/<lease>`. No other SDK function calls it. See [embedding](../../docs/embedding.md#applying-a-write-back).
- **Class selection.** `createClassSelector`, an opt-in helper that chooses `acquire.class` from a workload's recent RC trailers: the smallest class of the requested kind and policy whose limits cover the window's p95 memory, CPU and run time plus headroom, with each successful reading capped at the limits of the class it ran on, stepping up to more memory after an OOM or a longer timeout after a node timeout, even before the window has enough samples. It otherwise falls back to the requested class with too few samples (a zero memory or CPU reading counts as unavailable), drops execs the caller marks as cancelled, keeps a bounded window per workload, flavour, OS and Bun version and a bounded number of windows, falls back, when no class covers the window, only to a class no smaller than the requested class on any axis, and never returns a class outside the requested class's kind, network policy and flavours or the caller's allow-list, one whose flavours usable under the request's flavour and OS differ from the requested class's, or one with a smaller `pids`, output, disk, inode or TTL limit than the requested class. See [ADR 0010](../../docs/adr/0010-select-sandbox-classes-from-rolling-p95-metrics.md).
- **Terminal output.** `createTerminalSanitizer`, a streaming filter for child output an embedder prints to a terminal: it keeps plain text and SGR colour sequences and drops every other escape sequence.

Types are exported alongside the values and are erased at runtime.

## Structured run outcomes

`runClientOutcome` runs the same single-candidate protocol as `runClient` and invokes the configured output sinks at the same points. It resolves to a `RunClientOutcome`: `rc`; `deferReason` (`undefined` for usage and authoritative child results, including a child's own 75); and `stdout` and `stderr` copies of the text successfully written to those sinks, including any CLI cache, defer or timeout markers. Each copy is independently bounded to a UTF-8 prefix of at most 16 MiB, with `stdoutTruncated` or `stderrTruncated` reporting truncation. The bound applies only to the returned copies, never to forwarding into the caller's sinks.

## Export lock

`test/entry-exports.test.ts` imports the entry point as a namespace and compares its runtime keys with a literal list. Adding, renaming or removing an export fails that test until the list is updated in the same change.
