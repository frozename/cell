export {
  type BackendProbe,
  isAdoptionPreChange,
  isMoveUnsettled,
  type IsolationBackend,
  type ReusableRevalidation,
  revalidateThenAdopt,
  selectBackend,
  type SuspectRevalidation,
  UnitRemovalUnproven,
  type UnusedWorkspace,
  type WorkspaceAdoptionAttempt,
  WorkspaceAdoptionPreChange,
  WorkspaceMoveUnsettled,
  WorkspaceQuotaBreach,
  type WorkspaceTreeUsage,
} from "./backend.js";
export { ENV, type EnvEntry, type EnvName, type EnvSource, readEnv, resolveRoot } from "./env.js";
export {
  type ActionDependencyView,
  type ActionKeyInputs,
  type ActionToolchain,
  deriveActionKey,
  deriveInputTreeDigest,
} from "./exec/action-key.js";
export {
  type CachedCheck,
  type CheckCacheLimits,
  type CheckCacheOptions,
  CheckResultCache,
  runCachedCheck,
  type ShadowOutcome,
} from "./exec/check-cache.js";
export { scheduleDeadline, systemClock } from "./exec/clock.js";
export { needsWholeUnit, runStructuredExec } from "./exec/core.js";
export type {
  ExecClock,
  ExecOptions,
  ExecPhaseMarks,
  ExecSignal,
  GitImportEntry,
  GitImportOutcome,
  IsolationChild,
  IsolationExit,
  IsolationLeaseOptions,
  IsolationSpawnOptions,
  IsolationUnit,
  StructuredExecResult,
  WorkspaceStorageBudget,
} from "./exec/types.js";
export {
  LeaseRuntime,
  type LeaseRuntimeGitInInput,
  type LeaseRuntimeOptions,
  type LeaseRuntimeResult,
} from "./lease/runtime.js";
export {
  deriveContentNamespace,
  derivePrepareNamespace,
  type RegistryConfig,
  registryIdentity,
} from "./prepare/cache-key.js";
export { InputSlots } from "./prepare/input-slots.js";
export {
  DEFAULT_DEPENDENCY_INPUT_LIMITS,
  type DependencyInputLimits,
  validateDependencyInputs,
} from "./prepare/lockfile.js";
export { type Release, TupleLocks } from "./prepare/locks.js";
export {
  expandMembers,
  type ListDirectories,
  type MemberDirectory,
  parseMemberPatterns,
} from "./prepare/members.js";
export { runPrepare, type RunPrepareContext } from "./prepare/run.js";
export {
  type CacheTuple,
  type DependencyCachePublication,
  type DependencyCacheStore,
  type DependencyInputs,
  type DependencyPreparePin,
  type DependencyPreparer,
  type DependencyViews,
  type EntryCheck,
  type FillOutcome,
  PrepareInputError,
  type PrepareNetwork,
  type ValidatedInputs,
} from "./prepare/types.js";
export * from "./workspace/index.js";
