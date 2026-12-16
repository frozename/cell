import { expect, test } from "bun:test";

import * as linuxBackend from "#linux-backend";

// Kills: a renamed or dropped runtime export on the linux backend entry module.
test("linux backend export surface is unchanged", () => {
  expect(Object.keys(linuxBackend).sort()).toEqual([
    "ContainerLifecycle",
    "FETCH_DRIVER_START_FAILED",
    "FETCH_UNIT_PREFIX",
    "FetchUnit",
    "LeaseTeardown",
    "LinuxContainerBackend",
    "SLOT_QUOTA_REQUIRED_DETAIL",
    "STORAGE_ISOLATION_REQUIRED_DETAIL",
    "createHelperLauncher",
    "createSlotQuotaReader",
    "defaultStorageProber",
    "dependencyHelperMain",
    "dispatchCellHelper",
    "fetchBunfig",
    "fetchDriverSource",
    "fetchUnitName",
    "isAllowedCommandEnvironment",
    "isHostAffectingEnvironmentKey",
    "leaseMountsReason",
    "linuxBackends",
    "mountHasProjectQuota",
    "parseLsattrProjectLine",
    "parseSlotProjectQuota",
    "podmanCreateArgv",
    "podmanFetchArgv",
    "probeMountsReason",
    "readSlotProjectAttrs",
    "readSlotProjectQuota",
    "registryProxyPlan",
    "runDependencyHelper",
    "runPodmanProcess",
    "safeLeaseName",
    "startRegistryProxy",
    "storageLimitStatus",
  ]);
});
