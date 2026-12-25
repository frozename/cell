import * as executor from "@cell/executor";
import { expect, test } from "bun:test";

// Type-only exports are erased at runtime, so this locks the value surface of the entry point.
// Kills: a runtime export of @cell/executor added, renamed or dropped without updating this list.
test("the @cell/executor entry point exports exactly this runtime surface", () => {
  expect(Object.keys(executor).sort()).toEqual([
    "CheckResultCache",
    "DEFAULT_DEPENDENCY_INPUT_LIMITS",
    "ENV",
    "LeaseRuntime",
    "PrepareInputError",
    "SyncLeaseInvalid",
    "SyncQuota",
    "SyncReject",
    "SyncUnavailable",
    "TarArchiveReader",
    "TupleLocks",
    "UnitRemovalUnproven",
    "WorkPacer",
    "WorkspaceAdoptionPreChange",
    "WorkspaceMoveUnsettled",
    "WorkspaceQuotaBreach",
    "WorkspaceSync",
    "calculatePlan",
    "deriveActionKey",
    "deriveContentNamespace",
    "deriveInputTreeDigest",
    "derivePrepareNamespace",
    "expandMembers",
    "isAdoptionPreChange",
    "isMoveUnsettled",
    "needsWholeUnit",
    "parseMemberPatterns",
    "paxMilliseconds",
    "readEnv",
    "registryIdentity",
    "resolveRoot",
    "revalidateThenAdopt",
    "revalidateWorkspaceTree",
    "runCachedCheck",
    "runPrepare",
    "runStructuredExec",
    "scheduleDeadline",
    "selectBackend",
    "systemClock",
    "validateDependencyInputs",
  ]);
});
