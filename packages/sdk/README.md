# @cell/sdk

## Purpose

The client SDK over the sandbox contract. A client uses it to build and parse wire requests, run the client protocol against a node, prepare workspace archives, and turn exit codes and stderr into verdicts. It depends only on `@cell/contract`.

## Stability

Pre-alpha. The package is private and versioned `0.0.0`, and it tracks the draft sandbox v1 contract. It checks the contract version on the first verb and refuses a mismatching node (`ContractMismatchError`). Everything reachable from the entry point below is public; everything else under `src/` is internal.

## Entry points

The only entry point is `@cell/sdk` (`src/index.ts`). It exports runtime values in these groups:

- **Client run.** `runClient`, `createClientDependencies`, `createExchangeConnect`, `DeferError`.
- **Wire.** `buildAcquire`, `buildDataRequest`, `buildCliAcquire`, `buildCliExec`, `parseOffer`, `parseHello`, `parseAcquire`, `acquire`, `mapCliClass`, `decodeWireJson`.
- **Exit interpretation.** `interpretExit`, `interpretRunner`, `isNodeTimeout`.
- **Version.** `assertContractMatch`, `ContractMismatchError`.
- **Archives.** `prepareArchive`.
- **Terminal output.** `createTerminalSanitizer`, a streaming filter for child output an embedder prints to a terminal: it keeps plain text and SGR colour sequences and drops every other escape sequence.

Types are exported alongside the values and are erased at runtime.

## Export lock

`test/entry-exports.test.ts` imports the entry point as a namespace and compares its runtime keys with a literal list. Adding, renaming or removing an export fails that test until the list is updated in the same change.
