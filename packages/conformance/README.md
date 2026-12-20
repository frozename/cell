# @cell/conformance

## Purpose

The conformance suite that an implementation of the sandbox contract must pass. A client or an embedder uses it as a test dependency to run the contract's fixtures against its own implementation. It depends on `@cell/contract` and `@cell/sdk`.

## Stability

Pre-alpha. The package is private and versioned `0.0.0`. It currently holds the schema and exit-table checks and the hello check; the behavioural node suite is planned (#121). `SUITE_CONTRACT` names the contract version the suite checks. Everything reachable from the entry point below is public; the `corpus/` fixtures and everything else under `src/` are internal.

## Entry points

The only entry point is `@cell/conformance` (`src/index.ts`). It exports these runtime values:

- `SUITE_CONTRACT`, the contract version the suite targets.
- `checkHello`, `checkExitTable` and `checkSchemaRoundTrips`, each returning a list of violations.
- `validateSchemaWire`, a reference validator that takes a schema kind and a wire text, for use in a candidate's round trip.

Types are exported alongside the values and are erased at runtime.

## Export lock

`test/entry-exports.test.ts` imports the entry point as a namespace and compares its runtime keys with a literal list. Adding, renaming or removing an export fails that test until the list is updated in the same change.
