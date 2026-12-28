# @cell/executor

## Purpose

The node executor: lease-scoped command execution, the workspace store and sync, dependency prepare, the `CELL_*` environment registry, and isolation backend selection. It defines the `IsolationBackend` interface and never names an operating system; `@cell/backends` implements it. It depends only on `@cell/contract`.

## Stability

Pre-alpha. The package is private and versioned `0.0.0`. Embedders use only the entry point below and never its internals; the interface and helpers reachable from it are the supported surface, and everything else under `src/` may change without notice.

## Entry points

The only entry point is `@cell/executor` (`src/index.ts`). It exports runtime values in these groups:

- **Backend selection.** `selectBackend`, the workspace move, adoption and quota error classes (`WorkspaceMoveUnsettled`, `WorkspaceAdoptionPreChange`, `WorkspaceQuotaBreach`) and the move and adoption guards (`isMoveUnsettled`, `isAdoptionPreChange`).
- **Environment.** `ENV`, `readEnv`, `resolveRoot`. This is the only code that reads the environment.
- **Execution.** `runStructuredExec`, `needsWholeUnit`, `systemClock`, `scheduleDeadline`, `LeaseRuntime`.
- **Dependency prepare.** `runPrepare`, `PrepareInputError`, `TupleLocks`, `InputSlots`, the cache-key helpers (`derivePrepareNamespace`, `registryIdentity`), the lockfile helpers (`validateDependencyInputs`, `DEFAULT_DEPENDENCY_INPUT_LIMITS`) and the member helpers (`parseMemberPatterns`, `expandMembers`).
- **Workspace.** `WorkspaceSync`, `calculatePlan`, `revalidateWorkspaceTree`, the validators a request's layers share (`parseManifest`, `parsePlanResponse`, `checkedInspection`), `TarArchiveReader`, `paxMilliseconds` and the `SyncLeaseInvalid`, `SyncQuota`, `SyncReject` and `SyncUnavailable` error classes.

Types, including `IsolationBackend`, are exported alongside the values and are erased at runtime.

## Export lock

`test/entry-exports.test.ts` imports the entry point as a namespace and compares its runtime keys with a literal list. Adding, renaming or removing an export fails that test until the list is updated in the same change. `test/export-surface.test.ts` separately locks the workspace modules.

Helpers that only the executor's own tests need are not exported. Those tests import them from their source modules: relatively from `test/`, and through the package-private `#` subpath imports in `package.json` from nested test directories, where the layer rules forbid a relative import of `src/`. The `#` imports resolve only inside this package.
