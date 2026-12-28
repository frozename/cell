import { expect, test } from "bun:test";

import * as workspaceIndex from "../src/workspace/index.js";
import * as workspaceSync from "../src/workspace/sync.js";

// Kills: a renamed or dropped runtime export on the workspace index module.
test("workspace index export surface is unchanged", () => {
  expect(Object.keys(workspaceIndex).sort()).toEqual([
    "SyncCapacity",
    "SyncLeaseInvalid",
    "SyncQuota",
    "SyncReject",
    "SyncUnavailable",
    "TarArchiveReader",
    "WorkPacer",
    "WorkspaceSync",
    "calculatePlan",
    "checkedInspection",
    "inByteOrder",
    "maxArchiveMemoryBytes",
    "parseManifest",
    "parsePlanResponse",
    "paxMilliseconds",
    "revalidateWorkspaceTree",
  ]);
});

// Kills: validateDesiredManifest, WorkspaceSync or a Sync* error class becoming unexported from sync.js.
test("workspace sync export surface is unchanged", () => {
  expect(Object.keys(workspaceSync).sort()).toEqual([
    "SyncLeaseInvalid",
    "SyncPreempted",
    "SyncQuota",
    "SyncReject",
    "SyncUnavailable",
    "WorkspaceSync",
    "validateDesiredManifest",
  ]);
});
