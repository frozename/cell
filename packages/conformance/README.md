# @cell/conformance

## Purpose

The conformance suite that an implementation of the sandbox contract must pass. A client or an embedder uses it as a test dependency to run the contract's fixtures against its own implementation. It depends on `@cell/contract` and `@cell/sdk`.

## Stability

Pre-alpha. The package is private and versioned `0.0.0`. It holds the schema and exit-table checks, the hello check and the first two case groups of the behavioural node suite, the RC grammar and the refusal precedence. The caps and SSE groups are planned (#121). `SUITE_CONTRACT` names the contract version the suite checks. Everything reachable from the entry point below is public; the `corpus/` fixtures and everything else under `src/` are internal.

## Entry points

The only entry point is `@cell/conformance` (`src/index.ts`). It exports these runtime values:

- `SUITE_CONTRACT`, the contract version the suite targets.
- `checkHello`, `checkExitTable` and `checkSchemaRoundTrips`, each returning a list of violations.
- `runNodeConformance`, which runs the behavioural cases against a node and resolves to a list of violations.
- `validateSchemaWire`, a reference validator that takes a schema kind and a wire text, for use in a candidate's round trip.

Types are exported alongside the values and are erased at runtime.

### Behavioural node suite

`runNodeConformance(factory)` calls the factory once, drives the node over the handle it returns and closes the handle. A `NodeConformanceHandle` holds only `@cell/contract` and `@cell/sdk` types:

- `acquire`, a `check` or `build` acquire request the node grants. The suite holds one lease at a time, two in all.
- `control`, `acquire` and `release` authenticated as `acquire.client`.
- `exchange`, a `DataExchange` the node authenticates as that client.
- `foreignExchange`, a `DataExchange` to the same node authenticated as a different client.
- `close`, called once after the last case, even if a case failed.

The sandbox must have `/bin/sh`. An exchange that never settles is not timed out, so bound the run in the calling test. `node.rc.*` violations come from section 4.4 and `node.precedence.*` from section 4.7, stages 1 to 4. The `preempted` answer of stage 3 is not covered, because a handle cannot preempt a lease. The five-field RC trailer and the optional `phases` field are both accepted.

## Export lock

`test/entry-exports.test.ts` imports the entry point as a namespace and compares its runtime keys with a literal list. Adding, renaming or removing an export fails that test until the list is updated in the same change.
