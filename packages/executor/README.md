# @cell/executor

## Purpose

The node executor: lease-scoped command execution, the workspace store and sync, dependency prepare, the `CELL_*` environment registry, and isolation backend selection. It defines the `IsolationBackend` interface and never names an operating system; `@cell/backends` implements it. It depends only on `@cell/contract`.

## Stability

Pre-alpha. The package is private and versioned `0.0.0`. Embedders use only the entry point below and never its internals; the interface and helpers reachable from it are the supported surface, and everything else under `src/` may change without notice.

## Entry points

The only entry point is `@cell/executor` (`src/index.ts`). It exports runtime values in these groups:

- **Backend selection.** `selectBackend`, the workspace move, adoption and quota error classes (`WorkspaceMoveUnsettled`, `WorkspaceAdoptionPreChange`, `WorkspaceQuotaBreach`) and their `is*` guards.
- **Environment.** `ENV`, `readEnv`, `resolveRoot`, `InvalidRootError`. This is the only code that reads the environment.
- **Execution.** `runStructuredExec`, `needsWholeUnit`, `systemClock`, `scheduleDeadline`, `LeaseRuntime`.
- **Dependency prepare.** `runPrepare`, `PrepareInputError`, `TupleLocks`, the cache-key helpers (`deriveCacheKey`, `derivePrepareNamespace`, `computePatchSetDigest`, `registryIdentity`), the lockfile helpers (`parseBunLock`, `selectLockfile`, `validateLockfilePolicy`, `validateDependencyInputs`, `DEFAULT_DEPENDENCY_INPUT_LIMITS`) and the member helpers (`parseMemberPatterns`, `expandMembers`).
- **Workspace.** `WorkspaceSync`, `calculatePlan`, `classifyInspection`, `revalidateWorkspaceTree`, `TarArchiveReader`, `paxMilliseconds` and the `Sync*` error classes.

Types, including `IsolationBackend`, are exported alongside the values and are erased at runtime.

## Export lock

`test/entry-exports.test.ts` imports the entry point as a namespace and compares its runtime keys with a literal list. Adding, renaming or removing an export fails that test until the list is updated in the same change. `test/export-surface.test.ts` separately locks the workspace modules.
